import { useEffect, useRef, useState } from "react";
import { useOpenPresence, useSlidingIndicator } from "../motion";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Columns3,
  LayoutDashboard,
  LayoutGrid,
  List,
  RefreshCw,
} from "lucide-react";
import {
  EAGLE_SORT_FIELD_OPTIONS, SORT_FIELD_OPTIONS,
  SUBTITLE_FIELD_OPTIONS,
  type GalleryDisplayPreferences,
  type SortFieldOptionValue,
} from "../gallery-display";
import type { GallerySort, GallerySortOrder, ViewMode } from "../types";

const VIEW_MODES: ReadonlyArray<{ value: ViewMode; label: string; Icon: typeof Columns3 }> = [
  { value: "waterfall", label: "瀑布流", Icon: Columns3 },
  { value: "adaptive", label: "自适应", Icon: LayoutDashboard },
  { value: "grid", label: "网格", Icon: LayoutGrid },
  { value: "list", label: "列表", Icon: List },
];

interface ViewSettingsPopoverProps {
  viewMode: ViewMode;
  onViewModeChange: (value: ViewMode) => void;
  supportsPublication?: boolean;
  sort: GallerySort;
  sortOrder: GallerySortOrder;
  onSortChange: (value: SortFieldOptionValue) => void;
  onSortOrderChange: (value: GallerySortOrder) => void;
  includeSubfolders: boolean;
  onToggleIncludeSubfolders: (value: boolean) => void;
  display: GalleryDisplayPreferences;
  onDisplayChange: (next: GalleryDisplayPreferences) => void;
  sidebarVisible: boolean;
  onToggleSidebar: () => void;
  inspectorVisible: boolean;
  onToggleInspector: () => void;
  onResetView: () => void;
  onRefresh: () => void;
  refreshing: boolean;
}

function ToggleChip({
  label,
  checked,
  onClick,
  wide = false,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
  wide?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`vp-chip${checked ? " is-active" : ""}${wide ? " vp-chip-wide" : ""}`}
      onClick={onClick}
    >
      <span className="vp-chip-check" aria-hidden="true">
        {checked && <Check size={12} strokeWidth={2.5} />}
      </span>
      <span className="vp-chip-label">{label}</span>
    </button>
  );
}

export function ViewSettingsPopover({
  viewMode,
  onViewModeChange,
  supportsPublication,
  sort,
  sortOrder,
  onSortChange,
  onSortOrderChange,
  includeSubfolders,
  onToggleIncludeSubfolders,
  display,
  onDisplayChange,
  sidebarVisible,
  onToggleSidebar,
  inspectorVisible,
  onToggleInspector,
  onResetView,
  onRefresh,
  refreshing,
}: ViewSettingsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [innerMenu, setInnerMenu] = useState<"sort" | "subtitle" | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const subtitleMenuRef = useRef<HTMLDivElement>(null);
  const layoutSegRef = useRef<HTMLDivElement>(null);
  const orderSegRef = useRef<HTMLDivElement>(null);
  const qualitySegRef = useRef<HTMLDivElement>(null);
  const popoverPresence = useOpenPresence(open, 100);
  const sortMenuPresence = useOpenPresence(open && innerMenu === "sort", 100);
  const subtitleMenuPresence = useOpenPresence(open && innerMenu === "subtitle" && display.showSubtitle, 100);
  useSlidingIndicator(layoutSegRef, "button.is-active", `${open}:${viewMode}`);
  useSlidingIndicator(orderSegRef, "button.is-active", `${open}:${sort}:${sortOrder}`);
  useSlidingIndicator(qualitySegRef, "button.is-active", `${open}:${display.thumbnailQuality}`);

  const normalizedSort: SortFieldOptionValue = sort === "oldest" ? "newest" : sort;
  const activeSortLabel = SORT_FIELD_OPTIONS.find((option) => option.value === normalizedSort)?.label ?? "添加日期";
  const activeSubtitleLabel = SUBTITLE_FIELD_OPTIONS.find((option) => option.value === display.subtitleField)?.label ?? "尺寸";
  const isRandom = normalizedSort === "random";

  useEffect(() => {
    if (!display.showSubtitle && innerMenu === "subtitle") {
      setInnerMenu(null);
    }
  }, [display.showSubtitle, innerMenu]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!wrapRef.current || !target) return;
      if (!wrapRef.current.contains(target)) {
        setInnerMenu(null);
        setOpen(false);
        return;
      }
      if (innerMenu === "sort" && sortMenuRef.current && !sortMenuRef.current.contains(target)) {
        setInnerMenu(null);
      }
      if (innerMenu === "subtitle" && subtitleMenuRef.current && !subtitleMenuRef.current.contains(target)) {
        setInnerMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (innerMenu !== null) {
        setInnerMenu(null);
      } else {
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [innerMenu, open]);

  const updateDisplay = (patch: Partial<GalleryDisplayPreferences>) => {
    onDisplayChange({ ...display, ...patch });
  };

  return (
    <div className="view-popover-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`view-popover-trigger${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="视图设置"
        onClick={() => {
          setOpen((value) => {
            if (value) setInnerMenu(null);
            return !value;
          });
        }}
      >
        <LayoutGrid size={14} aria-hidden="true" />
        <span>视图</span>
        <ChevronDown size={13} className="view-trigger-chevron" aria-hidden="true" />
      </button>

      {popoverPresence.mounted && (
        <div className="view-popover" data-presence={popoverPresence.state} inert={popoverPresence.exiting || undefined} role="dialog" aria-label="视图设置">
          <section className="vp-section">
            <div className="vp-section-title">布局与排列</div>

            <div className="vp-layout-segmented" ref={layoutSegRef} role="radiogroup" aria-label="布局方式">
              {VIEW_MODES.map(({ value, label, Icon }) => {
                const active = viewMode === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={label}
                    title={label}
                    className={`vp-layout-btn${active ? " is-active" : ""}`}
                    onClick={() => onViewModeChange(value)}
                  >
                    <Icon size={15} aria-hidden="true" />
                  </button>
                );
              })}
            </div>

            <div className="vp-row">
              <span className="vp-row-label">排列</span>
              <div className="vp-row-controls">
                <div className="vp-select-wrap" ref={sortMenuRef}>
                  <button
                    type="button"
                    className={`vp-select-trigger${innerMenu === "sort" ? " is-open" : ""}`}
                    aria-haspopup="listbox"
                    aria-expanded={innerMenu === "sort"}
                    aria-label={`排序字段：${activeSortLabel}`}
                    onClick={() => setInnerMenu((current) => (current === "sort" ? null : "sort"))}
                  >
                    <span>{activeSortLabel}</span>
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                  {sortMenuPresence.mounted && (
                    <div className="vp-select-menu" data-presence={sortMenuPresence.state} inert={sortMenuPresence.exiting || undefined} role="listbox" aria-label="排序字段">
                      {(supportsPublication ? SORT_FIELD_OPTIONS : EAGLE_SORT_FIELD_OPTIONS).map((option) => {
                        const active = normalizedSort === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="option"
                            aria-selected={active}
                            className={active ? "is-active" : ""}
                            onClick={() => {
                              onSortChange(option.value);
                              setInnerMenu(null);
                            }}
                          >
                            <span>{option.label}</span>
                            {active && <Check size={13} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className={`vp-order-segmented${isRandom ? " is-disabled" : ""}`} ref={orderSegRef} role="radiogroup" aria-label="排列方向">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!isRandom && sortOrder === "desc"}
                    aria-label="降序"
                    title={isRandom ? "随机排列不支持升降序" : "降序"}
                    disabled={isRandom}
                    className={!isRandom && sortOrder === "desc" ? "is-active" : ""}
                    onClick={() => onSortOrderChange("desc")}
                  >
                    <ArrowDown size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!isRandom && sortOrder === "asc"}
                    aria-label="升序"
                    title={isRandom ? "随机排列不支持升降序" : "升序"}
                    disabled={isRandom}
                    className={!isRandom && sortOrder === "asc" ? "is-active" : ""}
                    onClick={() => onSortOrderChange("asc")}
                  >
                    <ArrowUp size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            <div className="vp-row">
              <span className="vp-row-label">画质</span>
              <div className="vp-quality-segmented" ref={qualitySegRef} role="radiogroup" aria-label="缩略图画质">
                <button
                  type="button"
                  role="radio"
                  aria-checked={display.thumbnailQuality === "performance"}
                  className={display.thumbnailQuality === "performance" ? "is-active" : ""}
                  onClick={() => updateDisplay({ thumbnailQuality: "performance" })}
                >
                  性能
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={display.thumbnailQuality === "quality"}
                  className={display.thumbnailQuality === "quality" ? "is-active" : ""}
                  onClick={() => updateDisplay({ thumbnailQuality: "quality" })}
                >
                  质量
                </button>
              </div>
            </div>
          </section>

          <section className="vp-section">
            <div className="vp-section-title">卡片信息</div>
            <div className="vp-chip-grid">
              <ToggleChip
                label="名称"
                checked={display.showName}
                onClick={() => updateDisplay({ showName: !display.showName })}
              />
              <ToggleChip
                label="扩展名"
                checked={display.showExt}
                onClick={() => updateDisplay({ showExt: !display.showExt })}
              />
              <ToggleChip
                label="格式标签"
                checked={display.showFormatBadge}
                onClick={() => updateDisplay({ showFormatBadge: !display.showFormatBadge })}
              />
              <ToggleChip
                label="标注数"
                checked={display.showAnnotationCount}
                onClick={() => updateDisplay({ showAnnotationCount: !display.showAnnotationCount })}
              />
              <ToggleChip
                label="子文件夹内容"
                checked={includeSubfolders}
                onClick={() => onToggleIncludeSubfolders(!includeSubfolders)}
                wide
              />
            </div>

            <div className="vp-subtitle-row">
              <ToggleChip
                label="简介"
                checked={display.showSubtitle}
                onClick={() => updateDisplay({ showSubtitle: !display.showSubtitle })}
              />
              <div className="vp-select-wrap" ref={subtitleMenuRef}>
                <button
                  type="button"
                  className={`vp-select-trigger${innerMenu === "subtitle" ? " is-open" : ""}`}
                  aria-haspopup="listbox"
                  aria-expanded={innerMenu === "subtitle"}
                  aria-label={`简介字段：${activeSubtitleLabel}`}
                  disabled={!display.showSubtitle}
                  onClick={() => setInnerMenu((current) => (current === "subtitle" ? null : "subtitle"))}
                >
                  <span>{activeSubtitleLabel}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
                {subtitleMenuPresence.mounted && (
                  <div className="vp-select-menu" data-presence={subtitleMenuPresence.state} inert={subtitleMenuPresence.exiting || undefined} role="listbox" aria-label="简介字段">
                    {SUBTITLE_FIELD_OPTIONS.map((option) => {
                      const active = display.subtitleField === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={active ? "is-active" : ""}
                          onClick={() => {
                            updateDisplay({ subtitleField: option.value });
                            setInnerMenu(null);
                          }}
                        >
                          <span>{option.label}</span>
                          {active && <Check size={13} aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="vp-section">
            <div className="vp-section-title">界面面板</div>
            <div className="vp-chip-grid">
              <ToggleChip label="左侧栏" checked={sidebarVisible} onClick={onToggleSidebar} />
              <ToggleChip label="检查器" checked={inspectorVisible} onClick={onToggleInspector} />
            </div>
          </section>

          <footer className="vp-footer">
            <button type="button" className="vp-reset-link" onClick={onResetView}>
              重置默认
            </button>
            <button
              type="button"
              className="vp-refresh-btn"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <RefreshCw size={12} className={refreshing ? "spin" : undefined} aria-hidden="true" />
              <span>刷新</span>
            </button>
          </footer>
        </div>
      )}
    </div>
  );
}
