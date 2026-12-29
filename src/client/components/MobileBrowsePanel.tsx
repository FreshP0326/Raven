import { Range } from "./SettingControls";
import { ArrowDown, ArrowUp, Check, ChevronRight, Grid2X2, Image as ImageIcon, LayoutGrid, List, PanelsTopLeft, RotateCcw, Shuffle, SlidersHorizontal, X } from "lucide-react";
import { EAGLE_SORT_FIELD_OPTIONS, SORT_FIELD_OPTIONS, SUBTITLE_FIELD_OPTIONS, type GalleryDisplayPreferences, type SortFieldOptionValue } from "../gallery-display";
import type { GallerySort, GallerySortOrder, ShapeFilterKey, ViewMode } from "../types";

interface QuickFilter {
  label: string;
  token: string;
  aliases: string[];
}

const quickFilters: QuickFilter[] = [
  { label: "全部素材", token: "类型:全部", aliases: ["类型:全部", "type:all"] },
  { label: "设计文件", token: "类型:设计", aliases: ["类型:设计", "类型:设计文件", "type:design"] },
  { label: "视频", token: "类型:视频", aliases: ["类型:视频", "type:video"] },
  { label: "PDF", token: "类型:文档", aliases: ["类型:文档", "类型:pdf", "type:document", "type:pdf"] },
  { label: "仅星标", token: "星标:true", aliases: ["星标:true", "starred:true", "星标:是"] },
  { label: "有备注", token: "有:备注", aliases: ["有:备注", "has:annotation", "has:备注"] },
];

const shapeOptions: Array<{ key: Exclude<ShapeFilterKey, "custom">; label: string }> = [
  { key: "landscape", label: "横图" },
  { key: "portrait", label: "竖图" },
  { key: "square", label: "方形" },
  { key: "panoramic-landscape", label: "细长横图" },
  { key: "panoramic-portrait", label: "细长竖图" },
  { key: "4:3", label: "4:3" },
  { key: "3:4", label: "3:4" },
  { key: "16:9", label: "16:9" },
  { key: "9:16", label: "9:16" },
];

const viewModes: Array<{ value: ViewMode; label: string; icon: typeof ImageIcon }> = [
  { value: "waterfall", label: "瀑布流", icon: PanelsTopLeft },
  { value: "adaptive", label: "自适应", icon: LayoutGrid },
  { value: "grid", label: "网格", icon: Grid2X2 },
  { value: "list", label: "列表", icon: List },
];

const colorPresets = ["", "gray", "#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#8b5cf6"];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAlias(query: string, aliases: string[]): boolean {
  return aliases.some((alias) => new RegExp(`(?:^|\\s)${escapeRegExp(alias)}(?=\\s|$)`, "i").test(query));
}

function toggleQueryFilter(query: string, filter: QuickFilter): string {
  if (!hasAlias(query, filter.aliases)) return `${query.trim()} ${filter.token}`.trim();
  let next = query;
  for (const alias of filter.aliases) {
    next = next.replace(new RegExp(`(?:^|\\s)${escapeRegExp(alias)}(?=\\s|$)`, "gi"), " ");
  }
  return next.replace(/\s+/g, " ").trim();
}

interface MobileBrowsePanelProps {
  open: boolean;
  query: string;
  color: string;
  colorAccuracy: number;
  shapes: ShapeFilterKey[];
  customShapeWidth: string;
  customShapeHeight: string;
  supportsPublication?: boolean;
  sort: GallerySort;
  sortOrder: GallerySortOrder;
  viewMode: ViewMode;
  display: GalleryDisplayPreferences;
  folderSelected: boolean;
  includeSubfolders: boolean;
  count: number;
  onClose: () => void;
  onQueryChange: (value: string) => void;
  onColorChange: (value: string) => void;
  onColorAccuracyChange: (value: number) => void;
  onToggleShape: (shape: ShapeFilterKey) => void;
  onCustomShapeWidthChange: (value: string) => void;
  onCustomShapeHeightChange: (value: string) => void;
  onClearShapes: () => void;
  onSortChange: (value: SortFieldOptionValue) => void;
  onSortOrderChange: (value: GallerySortOrder) => void;
  onReshuffle: () => void;
  onViewModeChange: (value: ViewMode) => void;
  onDisplayChange: (next: GalleryDisplayPreferences) => void;
  onIncludeSubfoldersChange: (value: boolean) => void;
  onClearAll: () => void;
}

export function MobileBrowsePanel({
  open,
  query,
  color,
  colorAccuracy,
  shapes,
  customShapeWidth,
  customShapeHeight,
  supportsPublication,
  sort,
  sortOrder,
  viewMode,
  display,
  folderSelected,
  includeSubfolders,
  count,
  onClose,
  onQueryChange,
  onColorChange,
  onColorAccuracyChange,
  onToggleShape,
  onCustomShapeWidthChange,
  onCustomShapeHeightChange,
  onClearShapes,
  onSortChange,
  onSortOrderChange,
  onReshuffle,
  onViewModeChange,
  onDisplayChange,
  onIncludeSubfoldersChange,
  onClearAll,
}: MobileBrowsePanelProps) {
  const hasFilters = Boolean(query || color || shapes.length > 0);
  const normalizedSort: SortFieldOptionValue = sort === "oldest" ? "newest" : sort;

  return (
    <aside className={`mobile-browse-panel ${open ? "is-open" : ""}`} aria-hidden={!open} inert={!open} aria-label="筛选与浏览设置">
      <div className="mobile-panel-head">
        <div>
          <SlidersHorizontal size={17} />
          <span><strong>浏览设置</strong><small>{count.toLocaleString()} 项已载入</small></span>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭浏览设置"><X size={19} /></button>
      </div>

      <div className="mobile-panel-scroll">
        <section className="mobile-panel-section current-filters">
          <div className="mobile-panel-section-title"><span>当前条件</span>{hasFilters && <button type="button" onClick={onClearAll}><RotateCcw size={12} />清除</button>}</div>
          {hasFilters ? (
            <div className="filter-summary">
              {query && <button type="button" onClick={() => onQueryChange("")}><span>搜索</span><strong>{query}</strong><X size={12} /></button>}
              {color && <button type="button" onClick={() => onColorChange("")}><i className={color === "gray" ? "is-gray" : ""} style={color.startsWith("#") ? { backgroundColor: color } : undefined} /><strong>{color === "gray" ? "黑白" : color}</strong><X size={12} /></button>}
              {shapes.length > 0 && <button type="button" onClick={onClearShapes}><span>形状</span><strong>{shapes.length} 项</strong><X size={12} /></button>}
            </div>
          ) : <p className="mobile-panel-empty">没有额外条件，当前保持图片画廊模式。</p>}
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>快速筛选</span></div>
          <div className="mobile-filter-grid">
            {quickFilters.map((filter) => {
              const active = hasAlias(query, filter.aliases);
              return <button type="button" className={active ? "is-active" : ""} key={filter.token} onClick={() => onQueryChange(toggleQueryFilter(query, filter))}>{active && <Check size={13} />}{filter.label}</button>;
            })}
          </div>
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>颜色</span><small>{color.startsWith("#") ? `容差 ${colorAccuracy}` : ""}</small></div>
          <div className="mobile-color-row">
            {colorPresets.map((preset) => (
              <button
                type="button"
                key={preset || "none"}
                className={`${color === preset ? "is-active" : ""} ${preset === "gray" ? "is-gray" : ""} ${!preset ? "is-none" : ""}`}
                style={preset.startsWith("#") ? { backgroundColor: preset } : undefined}
                onClick={() => onColorChange(preset)}
                aria-label={!preset ? "不限颜色" : preset === "gray" ? "黑白图片" : `颜色 ${preset}`}
              >{color === preset && <Check size={13} />}</button>
            ))}
            <label className="mobile-custom-color" aria-label="自定义颜色">
              <input type="color" value={color.startsWith("#") ? color : "#6ee7b7"} onChange={(event) => onColorChange(event.target.value)} />
              <span>+</span>
            </label>
          </div>
          {color.startsWith("#") && <><Range className="mobile-accuracy" min="5" max="40" value={colorAccuracy} onChange={(event) => onColorAccuracyChange(Number(event.target.value))} aria-label="颜色容差" /><output className="pref-pill">{colorAccuracy}</output></>}
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>形状</span>{shapes.length > 0 && <button type="button" onClick={onClearShapes}>清除</button>}</div>
          <div className="mobile-shape-grid">
            {shapeOptions.map((option) => <button type="button" className={shapes.includes(option.key) ? "is-active" : ""} key={option.key} onClick={() => onToggleShape(option.key)}>{option.label}</button>)}
            <button type="button" className={shapes.includes("custom") ? "is-active" : ""} onClick={() => onToggleShape("custom")}>自定义</button>
          </div>
          {shapes.includes("custom") && (
            <div className="mobile-custom-shape">
              <input inputMode="numeric" value={customShapeWidth} onChange={(event) => onCustomShapeWidthChange(event.target.value)} placeholder="宽" aria-label="自定义宽度" />
              <span>×</span>
              <input inputMode="numeric" value={customShapeHeight} onChange={(event) => onCustomShapeHeightChange(event.target.value)} placeholder="高" aria-label="自定义高度" />
            </div>
          )}
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>视图</span></div>
          <div className="mobile-view-grid">
            {viewModes.map((option) => {
              const Icon = option.icon;
              return <button type="button" className={viewMode === option.value ? "is-active" : ""} key={option.value} onClick={() => onViewModeChange(option.value)}><Icon size={16} /><span>{option.label}</span></button>;
            })}
          </div>
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>排列</span></div>
          <div className="mobile-order-row">
            <button
              type="button"
              disabled={normalizedSort === "random"}
              className={normalizedSort !== "random" && sortOrder === "desc" ? "is-active" : ""}
              onClick={() => onSortOrderChange("desc")}
            >
              <ArrowDown size={13} />降序
            </button>
            <button
              type="button"
              disabled={normalizedSort === "random"}
              className={normalizedSort !== "random" && sortOrder === "asc" ? "is-active" : ""}
              onClick={() => onSortOrderChange("asc")}
            >
              <ArrowUp size={13} />升序
            </button>
          </div>
          <div className="mobile-sort-list">
            {(supportsPublication ? SORT_FIELD_OPTIONS : EAGLE_SORT_FIELD_OPTIONS).map((option) => <button type="button" className={normalizedSort === option.value ? "is-active" : ""} key={option.value} onClick={() => onSortChange(option.value)}><span>{option.label}</span>{normalizedSort === option.value ? <Check size={15} /> : <ChevronRight size={15} />}</button>)}
          </div>
          {normalizedSort === "random" && <button type="button" className="mobile-reshuffle" onClick={onReshuffle}><Shuffle size={14} />重新随机</button>}
        </section>

        <section className="mobile-panel-section">
          <div className="mobile-panel-section-title"><span>画质与卡片信息</span></div>
          <div className="mobile-order-row">
            <button
              type="button"
              className={display.thumbnailQuality === "performance" ? "is-active" : ""}
              onClick={() => onDisplayChange({ ...display, thumbnailQuality: "performance" })}
            >
              性能
            </button>
            <button
              type="button"
              className={display.thumbnailQuality === "quality" ? "is-active" : ""}
              onClick={() => onDisplayChange({ ...display, thumbnailQuality: "quality" })}
            >
              质量
            </button>
          </div>
          <div className="mobile-filter-grid mobile-card-toggles">
            <button type="button" className={display.showName ? "is-active" : ""} onClick={() => onDisplayChange({ ...display, showName: !display.showName })}>{display.showName && <Check size={13} />}名称</button>
            <button type="button" className={display.showExt ? "is-active" : ""} onClick={() => onDisplayChange({ ...display, showExt: !display.showExt })}>{display.showExt && <Check size={13} />}扩展名</button>
            <button type="button" className={display.showFormatBadge ? "is-active" : ""} onClick={() => onDisplayChange({ ...display, showFormatBadge: !display.showFormatBadge })}>{display.showFormatBadge && <Check size={13} />}格式标签</button>
            <button type="button" className={display.showAnnotationCount ? "is-active" : ""} onClick={() => onDisplayChange({ ...display, showAnnotationCount: !display.showAnnotationCount })}>{display.showAnnotationCount && <Check size={13} />}标注数</button>
            <button type="button" className={display.showSubtitle ? "is-active" : ""} onClick={() => onDisplayChange({ ...display, showSubtitle: !display.showSubtitle })}>{display.showSubtitle && <Check size={13} />}简介</button>
          </div>
          {display.showSubtitle && (
            <select
              className="mobile-subtitle-select"
              aria-label="简介字段"
              value={display.subtitleField}
              onChange={(event) => {
                const value = event.target.value as GalleryDisplayPreferences["subtitleField"];
                onDisplayChange({ ...display, subtitleField: value });
              }}
            >
              {SUBTITLE_FIELD_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          )}
        </section>

        <section className="mobile-panel-section">
          <label className={`mobile-toggle-row ${folderSelected ? "" : "is-disabled"}`}>
            <span><strong>包含子文件夹</strong><small>{folderSelected ? "搜索与浏览当前文件夹的全部下级" : "选择文件夹后可用"}</small></span>
            <input type="checkbox" checked={includeSubfolders} disabled={!folderSelected} onChange={(event) => onIncludeSubfoldersChange(event.target.checked)} />
            <i />
          </label>
        </section>
      </div>

      <div className="mobile-panel-foot">向右滑动关闭</div>
    </aside>
  );
}
