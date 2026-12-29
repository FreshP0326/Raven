import { ArrowLeftRight, ChevronDown, ChevronUp, Columns2, Expand, Info, Link2, Link2Off, Minus, PanelRight, Plus, Rows2, SplitSquareHorizontal, X } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { api } from "../api";
import { itemDetailsCache } from "../item-details-cache";
import { fit, geometry, moveCamera, sourceName, swapCompareItems, zoomCamera, type Camera, type CompareLayout, type Geometry, type Slot, type Viewport } from "../compare";
import { formatBytes } from "../format";
import { detectClientMediaTier, mediaUrl } from "../media";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import { isRenderedPreview } from "../../server/media-types";
import type { GalleryItem, ItemDetails, MediaAccess } from "../types";
import { getUiZoomFactor } from "../ui-preferences";
import { isImageVisualItem } from "../visual-item";
import { useOpenPresence, useSlidingIndicator } from "../motion";
import { normalizeWheelDelta } from "../zoom";

interface CompareViewProps {
  origin?: DOMRect;
  originalsAllowed: boolean;
  thumbnailWidth?: ThumbnailWidth | null;
  supportsThumbnailVariants?: boolean;
  items: GalleryItem[];
  availableItems: GalleryItem[];
  mediaAccess: MediaAccess | null;
  onChangeItems: (next: GalleryItem[]) => void;
  onOpenLightbox?: (item: GalleryItem) => void;
  onKeep?: (slot: Slot) => void;
  busy: boolean;
  removedId?: string;
  onClose: () => void;
}

const modes = [
  ["columns", "并排", Columns2],
  ["rows", "上下", Rows2],
  ["curtain", "卷帘", SplitSquareHorizontal],
] as const;
const slots = [0, 1] as const;
const resolution = (item: GalleryItem) => item.width && item.height ? `${item.width}×${item.height}` : "未知";
const summary = (item: GalleryItem) => `${item.ext.toUpperCase()} · ${formatBytes(item.size) || "未知"}`;

function Source({ id }: { id: string }) {
  const cached = itemDetailsCache.get(id);
  const [name, setName] = useState(() => (cached ? sourceName(cached.sourceUrl) : "…"));
  useEffect(() => {
    const hit = itemDetailsCache.get(id);
    if (hit) {
      setName(sourceName(hit.sourceUrl));
      return;
    }
    const controller = new AbortController();
    api<ItemDetails>("/api/items/" + encodeURIComponent(id), { signal: controller.signal })
      .then((item) => {
        itemDetailsCache.set(item.id, item);
        setName(sourceName(item.sourceUrl));
      })
      .catch(() => { if (!controller.signal.aborted) setName("未知"); });
    return () => controller.abort();
  }, [id]);
  return <span title={name}>{name}</span>;
}

function Specs({ pair }: { pair: GalleryItem[] }) {
  const pixels = pair.map(item => item.width * item.height);
  return <table className="compare-specs">
    <caption>规格对比</caption>
    <tbody>
      <tr><th>分辨率</th>{pair.map((item, i) => <td key={item.id}>{resolution(item)}
        {pixels[1-i] > 0 && pixels[i] > pixels[1-i] && <em>更高清</em>}</td>)}</tr>
      <tr><th>格式</th>{pair.map(item => <td key={item.id}>{item.ext.toUpperCase()}</td>)}</tr>
      <tr><th>体积</th>{pair.map((item, i) => {
        const other = pair[1-i].size;
        const saving = Math.round(100 * (1 - item.size / other));
        return <td key={item.id}>{formatBytes(item.size) || "未知"}
          {item.size > 0 && item.size < other && <em>{saving > 0 && saving < 100 ? `节省 ${saving}%` : "更省空间"}</em>}</td>;
      })}</tr>
      <tr><th>来源</th>{pair.map(item => <td key={item.id}><Source id={item.id} /></td>)}</tr>
    </tbody>
  </table>;
}

function Curtain() {
  const position = useRef(50);
  const handle = useRef<HTMLDivElement>(null);
  const stageRectRef = useRef<DOMRect | null>(null);
  useLayoutEffect(() => {
    const parent = handle.current!.parentElement!;
    return () => { parent.style.removeProperty("--split"); };
  }, []);
  function setPosition(el: HTMLDivElement, value: number) {
    position.current = Math.min(100, Math.max(0, value));
    el.parentElement!.style.setProperty("--split", position.current + "%");
    el.setAttribute("aria-valuenow", String(Math.round(position.current)));
  }
  function slide(event: PointerEvent<HTMLDivElement>) {
    const stage = event.currentTarget.parentElement!;
    const rect = stageRectRef.current ?? stage.getBoundingClientRect();
    setPosition(event.currentTarget, (event.clientX - rect.left) * 100 / rect.width);
  }
  return <div ref={handle} className="compare-cut" role="slider" aria-label="卷帘位置" aria-valuenow={50} tabIndex={0}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      setPosition(event.currentTarget, position.current + (event.key === "ArrowLeft" ? -2 : 2));
    }}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      stageRectRef.current = event.currentTarget.parentElement?.getBoundingClientRect() ?? null;
      event.currentTarget.setPointerCapture(event.pointerId);
      slide(event);
    }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) slide(event); }}
    onPointerUp={() => { stageRectRef.current = null; }}
    onPointerCancel={() => { stageRectRef.current = null; }}>
    <span>◂ ▸</span>
  </div>;
}

export function CompareView({ origin, items, availableItems, originalsAllowed, thumbnailWidth = null, supportsThumbnailVariants = true, mediaAccess, busy, removedId, onKeep, onChangeItems, onOpenLightbox, onClose: finishClose }: CompareViewProps) {
  const [layout, setLayout] = useState<CompareLayout>("columns");
  const [sync, setSync] = useState(true);
  const [details, setDetails] = useState(() => window.innerWidth > 820);
  const [tray, setTray] = useState(false);
  const [picker, setPicker] = useState(false);
  const trayPresence = useOpenPresence(tray, 110);
  const pickerPresence = useOpenPresence(picker, 150);
  const [cameraAnimating, setCameraAnimating] = useState(false);
  const cameraTimerRef = useRef<number | null>(null);
  const modesRef = useRef<HTMLDivElement>(null);
  useSlidingIndicator(modesRef, 'button[aria-pressed="true"]', layout);
  useEffect(() => () => {
    if (cameraTimerRef.current !== null) window.clearTimeout(cameraTimerRef.current);
  }, []);
  function triggerCameraAnim() {
    setCameraAnimating(true);
    if (cameraTimerRef.current !== null) window.clearTimeout(cameraTimerRef.current);
    cameraTimerRef.current = window.setTimeout(() => {
      cameraTimerRef.current = null;
      setCameraAnimating(false);
    }, 220);
  }
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState<Slot>(1);
  const [shared, setShared] = useState(fit);
  const [cameras, setCameras] = useState<Record<string, Camera>>({});
  const [sizes, setSizes] = useState<Record<string, Viewport>>({});
  const [pane, setPane] = useState({ width: 1, height: 1 });
  const [loaded, setLoaded] = useState<Record<string, string>>({});
  const dialog = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const stage = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; g: Geometry; slot: Slot } | null>(null);
  const dragRafRef = useRef(0);
  const pendingDragRef = useRef<{ slot: Slot; camera: Camera } | null>(null);
  const upgradedOriginalsRef = useRef(new Set<string>());
  const mediaTier = detectClientMediaTier();
  useEffect(() => () => {
    if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current);
  }, []);
  const firstId = items[0].id;
  const pair = items.slice(0, 2);
  const single = pair.length === 1;
  const active = single ? 0 : focus;
  const curtain = !single && layout === "curtain";
  const thumb = (item: GalleryItem) => {
    const base = mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess, undefined, mediaTier, thumbnailWidth, supportsThumbnailVariants);
    return isRenderedPreview(item.previewCapability) ? `${base}&design=1` : base;
  };
  const views = pair.map(item => {
    const g = geometry(item.width && item.height ? item : sizes[item.id] ?? pane, pane, sync ? shared : cameras[item.id] ?? fit);
    const shouldUpgrade = originalsAllowed && item.previewCapability === "native-image" && (g.scale > 1.35 || upgradedOriginalsRef.current.has(item.id));
    if (shouldUpgrade) upgradedOriginalsRef.current.add(item.id);
    return { ...g, src: mediaUrl(item.id, item.modificationTime, shouldUpgrade ? "original" : "preview", mediaAccess, undefined, mediaTier) };
  });
  const ready = !single && views.every((v, i) => loaded[pair[i].id] === v.src);
  const canKeep = ready && !!onKeep && !busy;
  const candidates = useMemo(() => {
    if (!picker) return [];
    const ids = new Set(items.map(item => item.id));
    const q = query.trim().toLowerCase();
    return availableItems.filter(item => item.id !== removedId && !ids.has(item.id) && isImageVisualItem(item)
      && (!q || (item.name + "." + item.ext).toLowerCase().includes(q))).slice(0, 100);
  }, [availableItems, items, picker, query, removedId]);

  useLayoutEffect(() => {
    const root = dialog.current!;
    const previous = document.activeElement;
    root.focus({ preventScroll: true });
    document.body.classList.add("modal-open");
    const animations: Animation[] = [];
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const enter = (el: Element, transform: string, duration: number) => {
        animations.push(el.animate(
          [{ opacity: 0, transform }, { opacity: 1, transform: "none" }],
          { duration, easing: "cubic-bezier(.18,.82,.2,1)" },
        ));
      };
      enter(root, "none", 160);
      enter(root.querySelector(".compare-island")!, "translateY(-24px)", 280);
      const sidebar = root.querySelector(".compare-details")!;
      if (!sidebar.hasAttribute("inert")) enter(sidebar, "translateX(38px)", 260);
      const panes = stage.current!.querySelectorAll(".compare-pane");
      if (origin && origin.width && panes[1]) {
        const dest = panes[1].getBoundingClientRect();
        const zoom = getUiZoomFactor();
        const dx = (origin.left + origin.width / 2 - dest.left - dest.width / 2) / zoom;
        const dy = (origin.top + origin.height / 2 - dest.top - dest.height / 2) / zoom;
        const scale = Math.min(origin.width / dest.width, origin.height / dest.height, 1);
        enter(panes[0], "scale(.96)", 210);
        enter(panes[1], `translate(${dx}px,${dy}px) scale(${scale})`, 300);
      } else {
        enter(root.querySelector(".compare-frame")!, "scale(.96)", 220);
      }
    }
    return () => {
      animations.forEach(animation => animation.cancel());
      document.body.classList.remove("modal-open");
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [origin]);

  function closeTo(done: () => void) {
    if (closing.current) return;
    closing.current = true;
    const root = dialog.current;
    if (!root || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return done();
    root.inert = true;
    const exit = root.animate(
      [{ opacity: getComputedStyle(root).opacity, transform: "none" }, { opacity: 0, transform: "scale(.965)" }],
      { duration: 180, easing: "cubic-bezier(.4,0,.8,.6)", fill: "forwards" },
    );
    exit.onfinish = () => { if (root.isConnected) done(); };
  }
  function onClose() { closeTo(finishClose); }

  useLayoutEffect(() => {
    const el = first.current!;
    const measure = () => setPane({ width: Math.max(1, el.clientWidth), height: Math.max(1, el.clientHeight) });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [layout, single, firstId]);

  function update(slot: Slot, camera: Camera) {
    if (sync) setShared(camera);
    else setCameras(prev => ({ ...prev, [pair[slot].id]: camera }));
  }
  function toggleSync() {
    if (sync) setCameras(Object.fromEntries(pair.map(item => [item.id, shared])));
    else setShared(cameras[pair[active].id] ?? fit);
    setSync(!sync);
  }
  function zoom(slot: Slot, factor?: number, event?: MouseEvent | WheelEvent) {
    const isWheel = Boolean(event && "deltaY" in event);
    if (isWheel) {
      if (cameraTimerRef.current !== null) {
        window.clearTimeout(cameraTimerRef.current);
        cameraTimerRef.current = null;
      }
      setCameraAnimating(false);
    } else {
      triggerCameraAnim();
    }
    const g = views[slot];
    const rect = stage.current!.querySelectorAll(".compare-pane")[slot].getBoundingClientRect();
    const x = event ? (event.clientX - rect.left - rect.width / 2) / getUiZoomFactor() : 0;
    const y = event ? (event.clientY - rect.top - rect.height / 2) / getUiZoomFactor() : 0;
    const actual = Math.abs(g.scale * g.ratio - 1) < .001;
    const target = factor === undefined ? (actual ? 1 : 1 / g.ratio) : g.scale * factor;
    setFocus(slot);
    update(slot, zoomCamera(g, target, x, y));
  }
  function change(next: GalleryItem[]) {
    if (busy) return;
    if (!next.length) return onClose();
    onChangeItems(next);
  }
  function add() { setQuery(""); setPicker(true); }
  function keep(slot: Slot) {
    if (!canKeep) return;
    setTray(false);
    onKeep(slot);
  }
  const onWheel = useEffectEvent((event: WheelEvent) => {
      event.preventDefault();
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".compare-pane") : null;
      if (!target) return;
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode, target.clientHeight);
      zoom(target === first.current ? 0 : 1, Math.exp(-delta * .0022), event);
  });
  useEffect(() => {
    const el = stage.current!;
    function wheel(event: WheelEvent) { onWheel(event); }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- React Effect Events read the latest render without resubscribing.
  }, []);
  const shortcuts = useEffectEvent((event: KeyboardEvent) => {
    if (closing.current || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (picker) { setPicker(false); dialog.current?.focus(); }
      else onClose();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || picker || event.target instanceof HTMLInputElement) return;
    const key = event.key.toLowerCase();
    if (event.shiftKey && key !== "+") return;
    if (!["1", "2", " ", "s", "tab", "0", "-", "+", "="].includes(key)) return;
    event.preventDefault();
    if (event.repeat && !["-", "+", "="].includes(key)) return;
    if (key === "1" || key === "2") keep(key === "1" ? 0 : 1);
    else if (key === "s" || key === " ") toggleSync();
    else if (key === "tab") setLayout(curtain ? "columns" : "curtain");
    else if (key === "0") update(active, fit);
    else zoom(active, key === "-" ? .8 : 1.25);
  });
  useEffect(() => {
    function keydown(event: KeyboardEvent) { shortcuts(event); }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shortcuts is an Effect Event.
  }, []);
  const g = views[active];
  return <div className="compare-overlay" ref={dialog} role="dialog" aria-modal="true" aria-label="图片对比" tabIndex={-1}>
    <nav className="compare-island" inert={picker} aria-label="对比工具">
      <div className="compare-modes" ref={modesRef}>{modes.map(([key, label, Icon]) =>
        <button key={key} aria-pressed={layout === key} onClick={() => setLayout(key)}><Icon />{label}</button>)}</div>
      <i />
      <button aria-pressed={sync} title="同步缩放与平移 (S / 空格)" onClick={toggleSync}>{sync ? <Link2 /> : <Link2Off />}同步</button>
      <i />
      <button aria-label="缩小" onClick={() => zoom(active, .8)}><Minus /></button>
      <button className="compare-percent" title="100% / 适应窗口" onClick={() => zoom(active)}>{Math.max(1, Math.round(g.ratio * g.scale * 100))}%</button>
      <button aria-label="放大" onClick={() => zoom(active, 1.25)}><Plus /></button>
      <i />
      <button aria-label="互换图 1 和图 2" disabled={single || busy} onClick={() => change(swapCompareItems(items, 0, 1))}><ArrowLeftRight /></button>
      <i />
      <button onClick={add} disabled={busy}><Plus />添加</button>
      <i />
      <button aria-label="对比详情" aria-expanded={details} onClick={() => setDetails(!details)}><PanelRight /></button>
      <i />
      <button aria-label="关闭对比视图" title="关闭 (Esc)" onClick={onClose}><X /></button>
    </nav>
    <div className="compare-work" inert={picker} data-details={details}>
      <div className="compare-frame">
        <div className={`compare-stage${cameraAnimating ? " is-camera-animating" : ""}`} data-mode={single ? "single" : layout} ref={stage}>
          {pair.map((item, i) => {
            const slot = slots[i];
            const v = views[i];
            return <div className="compare-pane" key={item.id} ref={i === 0 ? first : undefined}
              aria-label={`图 ${i+1} · ${item.name}`}
              onDoubleClick={event => zoom(slot, undefined, event)}
              onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary) return;
                if (cameraTimerRef.current !== null) {
                  window.clearTimeout(cameraTimerRef.current);
                  cameraTimerRef.current = null;
                }
                setCameraAnimating(false);
                setFocus(slot);
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, g: v, slot };
              }}
              onPointerMove={event => {
                const d = drag.current;
                if (!d || d.pointer !== event.pointerId || d.slot !== slot || d.g.scale <= 1) return;
                pendingDragRef.current = {
                  slot,
                  camera: moveCamera(d.g, (event.clientX - d.x) / getUiZoomFactor(), (event.clientY - d.y) / getUiZoomFactor()),
                };
                if (!dragRafRef.current) {
                  dragRafRef.current = requestAnimationFrame(() => {
                    dragRafRef.current = 0;
                    const pending = pendingDragRef.current;
                    if (pending) {
                      pendingDragRef.current = null;
                      update(pending.slot, pending.camera);
                    }
                  });
                }
              }}
              onLostPointerCapture={() => { drag.current = null; }}>
              <img draggable={false} decoding="async" src={v.src} alt={item.name}
                style={{
                  width: v.width, height: v.height,
                  backgroundImage: loaded[item.id] ? undefined : `url("${thumb(item)}")`,
                  transform: `translate3d(${v.x}px,${v.y}px,0) scale(${v.scale})`,
                }}
                onLoad={event => {
                  const img = event.currentTarget;
                  if (!item.width || !item.height) setSizes(prev => ({ ...prev, [item.id]: { width: img.naturalWidth, height: img.naturalHeight } }));
                  setLoaded(prev => ({ ...prev, [item.id]: v.src }));
                }}
                onError={() => setLoaded(prev => ({ ...prev, [item.id]: "error" }))} />
              {loaded[item.id] === "error" && <span>图片加载失败</span>}
            </div>;
          })}
          {pair.map((item, i) => <div key={"label"+item.id} className={"compare-label label-"+i}>
            {i+1} · {curtain ? "" : resolution(item) + " · "}{summary(item)}
          </div>)}
          {curtain && <Curtain />}
        </div>
        <div className="compare-queue">
          {trayPresence.mounted && <div className="compare-tray" data-presence={trayPresence.state}>
            {items.map((item, i) => <div key={item.id}>
              <button disabled={busy} title={i < 2 ? item.name : `换入图 ${active+1} · ${item.name}`} aria-pressed={i === active}
                onClick={() => {
                  if (i < 2) setFocus(slots[i]);
                  else change(swapCompareItems(items, active, i));
                }}><img src={thumb(item)} alt={item.name} loading="lazy" />{i < 2 && <b>{i+1}</b>}</button>
              {items.length > 2 && <button disabled={busy} aria-label={`移出队列 ${item.name}`} onClick={() => change(items.filter(x => x.id !== item.id))}><X /></button>}
            </div>)}
          </div>}
          <div><button aria-expanded={tray} onClick={() => setTray(!tray)}>对比队列 {pair.length}/{items.length}
            {tray ? <ChevronDown /> : <ChevronUp />}</button>
            {pair.map((item, i) => <button key={item.id} title={item.name} onClick={() => { setFocus(slots[i]); setTray(true); }}><img src={thumb(item)} alt={item.name} /></button>)}
            <button disabled={busy} aria-label="添加对比图" onClick={add}><Plus /></button>
          </div>
        </div>
      </div>
      <aside className="compare-details" inert={!details}>
        <header>对比详情 <span title="点击缩略图选择要替换的槽位"><Info /></span>
          {onOpenLightbox && <button title="在灯箱中打开当前图" aria-label="在灯箱中打开当前图" onClick={() => closeTo(() => onOpenLightbox(pair[active]))}><Expand /></button>}
          <button aria-label="收起详情" onClick={() => setDetails(false)}><X /></button>
        </header>
        <div className="compare-thumbs">{pair.map((item, i) =>
          <button key={item.id} aria-pressed={active === i} onClick={() => { setFocus(slots[i]); setTray(true); if (window.innerWidth <= 820) setDetails(false); }}>
            <strong>图 {i+1} · {item.ext.toUpperCase()}</strong><img src={thumb(item)} alt={item.name} />{summary(item)}
          </button>)}</div>
        {single ? <button className="compare-next" onClick={add}><Plus />添加下一张</button> : <Specs pair={pair} />}
        <footer>
          {!single && onKeep && <div>{slots.map(i => <button key={i} disabled={!canKeep} data-primary={active === i}
            title={`将图 ${2-i}「${pair[1-i].name}」移入回收站`} onClick={() => keep(i)}>保留图 {i+1}</button>)}</div>}
          <button disabled={busy} onClick={() => change(items.slice(2))}>{single ? "完成对比" : "均保留"}</button>
          {!single && onKeep && <small>快捷键 <kbd>1</kbd> 保留图 1 <kbd>2</kbd> 保留图 2</small>}
        </footer>
      </aside>
    </div>
    {pickerPresence.mounted && <div className="compare-mask" data-presence={pickerPresence.state} onMouseDown={event => { if (event.target === event.currentTarget) setPicker(false); }}>
      <div className="compare-picker">
        <header>添加对比图<button aria-label="关闭添加" onClick={() => { setPicker(false); dialog.current?.focus(); }}><X /></button></header>
        <input autoFocus placeholder="搜索当前列表中的图片或格式" value={query} onChange={e => setQuery(e.target.value)} />
        <div>{candidates.map(item => <button key={item.id} disabled={busy} onClick={() => {
          change([...items, item]); setPicker(false); setTray(true); dialog.current?.focus();
        }}><img src={thumb(item)} loading="lazy" alt="" />{item.name}</button>)}
        {!candidates.length && <span>没有可添加的图片</span>}</div>
      </div>
    </div>}
  </div>;
}
