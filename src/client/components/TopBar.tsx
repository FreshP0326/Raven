import {ContextMenu,type PointMenu} from "./ContextMenu";
import {TagRows} from "./TagChipsEditor";
import { memo, useState } from "react";
import type { FocusEvent as ReactFocusEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { ChevronDown, Layers, Menu, Moon, PanelTopClose, PanelTopOpen, RotateCcw, Settings, SlidersHorizontal, SquareCheck, Sun, Trash2 } from "lucide-react";
import { SORT_FIELD_OPTIONS, type GalleryDisplayPreferences, type SortFieldOptionValue } from "../gallery-display";
import type { ActiveFilter, Folder, GallerySort, GallerySortOrder, IndexStatus, ShapeCounts, ShapeFilterKey, ViewMode } from "../types";
import type { CollectWarning, ImportEntry } from "../import/types";
import type { Theme, ThemeTransitionOrigin } from "../theme";
import { ColorFilter } from "./ColorFilter";
import { ImportButton } from "./ImportButton";
import { ShapeFilter } from "./ShapeFilter";
import { SearchBox } from "./SearchBox";
import { ViewSettingsPopover } from "./ViewSettingsPopover";

interface TopBarProps {
  workView?: { grouped: boolean; toggle: () => void };
  query: string;
  onQueryChange: (value: string) => void;
  searchError: { message: string; start?: number; end?: number } | null;
  folder: string | null;
  includeSubfolders: boolean;
  onToggleIncludeSubfolders: (value: boolean) => void;
  supportsPublication?: boolean;
  sort: GallerySort;
  sortOrder: GallerySortOrder;
  onSortChange: (value: SortFieldOptionValue) => void;
  onSortOrderChange: (value: GallerySortOrder) => void;
  display: GalleryDisplayPreferences;
  onDisplayChange: (next: GalleryDisplayPreferences) => void;
  sidebarVisible: boolean;
  onToggleSidebar: () => void;
  inspectorVisible: boolean;
  onToggleInspector: () => void;
  onResetView: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  artistTitle?: boolean;
  title: string;
  onLibraryMenu?: (x: number, y: number) => void;
  folderTrail: Folder[];
  onSelectFolder: (id: string | null) => void;
  count: number;
  hasMore: boolean;
  index: IndexStatus | null;
  onOpenSidebar: () => void;
  onOpenBrowsePanel: () => void;
  onOpenSettings: () => void;
  activeFilterCount: number;
  activeFilters: ActiveFilter[];
  onRemoveFilter: (filter: ActiveFilter) => void;
  onClearFilters: () => void;
  shapes: ShapeFilterKey[];
  customShapeWidth: string;
  customShapeHeight: string;
  shapeCountsKey: string;
  loadShapeCounts: (signal?: AbortSignal) => Promise<ShapeCounts>;
  onToggleShape: (shape: ShapeFilterKey) => void;
  onCustomShapeWidthChange: (value: string) => void;
  onCustomShapeHeightChange: (value: string) => void;
  onClearShapes: () => void;
  color: string;
  colorAccuracy: number;
  onColorChange: (value: string) => void;
  onColorAccuracyChange: (value: number) => void;
  viewMode: ViewMode;
  onViewModeChange: (value: ViewMode) => void;
  isAdmin: boolean;
  importBusy: boolean;
  onCollect: (kind: "note" | "links" | "txt" | "url") => void;
  onImport: (entries: ImportEntry[], warnings: CollectWarning[]) => void;
  selectionMode: boolean;
  selectedCount: number;
  onToggleSelectionMode: () => void;
  onTrashSelected: () => void;
  trashView: boolean;
  onRestoreSelected: () => void;
  onExitTrash: () => void;
  theme: Theme;
  onToggleTheme: (origin?: ThemeTransitionOrigin) => void;
  topBarHidden: boolean;
  showTopBarFloatingButton: boolean;
  onToggleTopBar: () => void;
  isAutoMode: boolean;
  topBarAutoOpen: boolean;
  topBarRef: RefObject<HTMLDivElement | null>;
  onTopBarPointerEnter: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onTopBarPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onTopBarFocusCapture: () => void;
  onTopBarBlurCapture: (event: ReactFocusEvent<HTMLDivElement>) => void;
}

export const TopBar = memo(function TopBar({
  query,
  onQueryChange,
  searchError,
  folder,
  includeSubfolders,
  onToggleIncludeSubfolders,
  supportsPublication,
  sort,
  sortOrder,
  onSortChange,
  onSortOrderChange,
  display,
  onDisplayChange,
  sidebarVisible,
  onToggleSidebar,
  inspectorVisible,
  onToggleInspector,
  onResetView,
  onRefresh,
  refreshing,
  workView,
  artistTitle,
  title,
  onLibraryMenu,
  folderTrail,
  onSelectFolder,
  count,
  hasMore,
  index,
  onOpenSidebar,
  onOpenBrowsePanel,
  onOpenSettings,
  activeFilterCount,
  activeFilters,
  onRemoveFilter,
  onClearFilters,
  shapes,
  customShapeWidth,
  customShapeHeight,
  shapeCountsKey,
  loadShapeCounts,
  onToggleShape,
  onCustomShapeWidthChange,
  onCustomShapeHeightChange,
  onClearShapes,
  color,
  colorAccuracy,
  onColorChange,
  onColorAccuracyChange,
  viewMode,
  onViewModeChange,
  isAdmin,
  importBusy,
  onCollect,
  onImport,
  selectionMode,
  selectedCount,
  onToggleSelectionMode,
  onTrashSelected,
  trashView,
  onRestoreSelected,
  onExitTrash,
  theme,
  onToggleTheme,
  topBarHidden,
  showTopBarFloatingButton,
  onToggleTopBar,
  isAutoMode,
  topBarAutoOpen,
  topBarRef,
  onTopBarPointerEnter,
  onTopBarPointerLeave,
  onTopBarFocusCapture,
  onTopBarBlurCapture,
}: TopBarProps) {
  const [tagMenu,setTagMenu]=useState<PointMenu & {tag:string}>();
  const normalizedSort = sort === "oldest" ? "newest" : sort;
  const activeSortLabel = SORT_FIELD_OPTIONS.find((option) => option.value === normalizedSort)?.label ?? "添加日期";
  const progress = index && index.expected > 0 ? Math.min(100, Math.round(index.indexed / index.expected * 100)) : 0;
  const toggleLabel = topBarHidden ? "显示顶部栏" : "隐藏顶部栏";
  const ToggleIcon = topBarHidden ? PanelTopOpen : PanelTopClose;
  const topBarClass = isAutoMode
    ? (topBarAutoOpen ? "topbar-stack is-auto-open" : "topbar-stack is-auto-hidden")
    : (topBarHidden ? "topbar-stack is-hidden" : "topbar-stack");
  return (
    <div
      ref={topBarRef}
      className={topBarClass}
      onPointerEnter={onTopBarPointerEnter}
      onPointerLeave={onTopBarPointerLeave}
      onFocusCapture={onTopBarFocusCapture}
      onBlurCapture={onTopBarBlurCapture}
    >
      <header className="topbar">
        <div className="topbar-title">
          <button className="mobile-menu" onClick={onOpenSidebar} aria-label="打开文件夹">
            <Menu size={19} />
          </button>
          <div className="topbar-heading">
            <div className="folder-heading">
              <h1 className={artistTitle ? "folder-breadcrumb artist-name" : "folder-breadcrumb"} aria-label="目录路径">
              <button className={folderTrail.length > 0 || trashView ? "breadcrumb-root has-children" : "breadcrumb-root"} type="button" onClick={() => { if (trashView) onExitTrash(); else onSelectFolder(null); }}>{title}</button>
              {onLibraryMenu && <button type="button" aria-label="素材库操作" onClick={event => {
                const rect = event.currentTarget.getBoundingClientRect();
                onLibraryMenu(rect.left, rect.bottom);
              }}><ChevronDown size={15} /></button>}
              {!trashView && folderTrail.slice(0, -1).map((item) => (
                <span className="breadcrumb-part" key={item.id}>
                  <span aria-hidden="true">/</span>
                  <button type="button" onClick={() => onSelectFolder(item.id)}>{item.name}</button>
                </span>
              ))}
              </h1>
              {(trashView || folderTrail.length > 0) && (
                <h2 className="folder-current-title">{trashView ? "回收站" : folderTrail.at(-1)?.name}</h2>
              )}
              <p>{count > 0 && hasMore ? `已载入 ${count.toLocaleString()}+ 项` : `共 ${count.toLocaleString()} 项`}{index && index.phase !== "ready" && index.expected > 0 ? ` · 索引 ${progress}%` : ""}</p>
            </div>
          </div>
        </div>
        <div className="topbar-tools">
        <SearchBox value={query} onChange={onQueryChange} folder={folder} includeSubfolders={includeSubfolders} trash={trashView} error={searchError} />
        </div>
      </header>
      <div className="topbar-secondary">
        <div className="topbar-filter-tools">
        <ColorFilter value={color} accuracy={colorAccuracy} onChange={onColorChange} onAccuracyChange={onColorAccuracyChange} />
        <ShapeFilter
          selected={shapes}
          customWidth={customShapeWidth}
          customHeight={customShapeHeight}
          countsKey={shapeCountsKey}
          loadCounts={loadShapeCounts}
          onToggle={onToggleShape}
          onCustomWidthChange={onCustomShapeWidthChange}
          onCustomHeightChange={onCustomShapeHeightChange}
          onClear={onClearShapes}
        />
        {isAdmin && !trashView && <ImportButton onCollect={onCollect} onImport={onImport} disabled={importBusy} />}
        <button
          type="button"
          className={`bulk-select-button${selectionMode ? " is-active" : ""}`}
          onClick={onToggleSelectionMode}
          aria-pressed={selectionMode}
          aria-label={selectionMode ? `已选 ${selectedCount} 项，点击退出选择` : "多选（对比 / 批量管理）"}
          title={selectionMode ? `已选 ${selectedCount} 项（点击退出）` : "多选（对比 / 批量管理）"}
        >
          <SquareCheck size={16} />
          {selectionMode && selectedCount > 0 && <b>{selectedCount}</b>}
        </button>
        </div>
        <div className="topbar-view-tools">
        {isAdmin && selectionMode && selectedCount > 0 && (trashView
          ? <button type="button" className="bulk-restore-button" onClick={onRestoreSelected} title="还原所选" aria-label="还原所选"><RotateCcw size={15} /></button>
          : <button type="button" className="bulk-trash-button" onClick={onTrashSelected} title="移入回收站" aria-label="移入回收站"><Trash2 size={15} /></button>
        )}
        {workView && <button type="button" className={`bulk-select-button${workView.grouped ? " is-active" : ""}`}
          aria-label="聚合多图作品" aria-pressed={workView.grouped} title={workView.grouped ? "展开全部图片" : "聚合多图作品"}
          onClick={workView.toggle}><Layers size={15}/></button>}
        <ViewSettingsPopover
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          supportsPublication={supportsPublication}
          sort={sort}
          sortOrder={sortOrder}
          onSortChange={onSortChange}
          onSortOrderChange={onSortOrderChange}
          includeSubfolders={includeSubfolders}
          onToggleIncludeSubfolders={onToggleIncludeSubfolders}
          display={display}
          onDisplayChange={onDisplayChange}
          sidebarVisible={sidebarVisible}
          onToggleSidebar={onToggleSidebar}
          inspectorVisible={inspectorVisible}
          onToggleInspector={onToggleInspector}
          onResetView={onResetView}
          onRefresh={onRefresh}
          refreshing={refreshing}
        />
        <button className={`mobile-browse-button ${activeFilterCount > 0 ? "is-active" : ""}`} onClick={onOpenBrowsePanel} aria-label="打开筛选与浏览设置">
          <span className="browse-sort-label">{activeSortLabel}</span>
          <SlidersHorizontal size={18} />
          {activeFilterCount > 0 && <span className="browse-filter-count">{Math.min(activeFilterCount, 9)}</span>}
        </button>
        <button
          type="button"
          className="mobile-settings-button"
          onClick={onOpenSettings}
          aria-label="打开设置"
          title="设置"
        >
          <Settings size={16} />
        </button>
        <button
          type="button"
          className="theme-toggle"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onToggleTheme({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
          }}
          title={theme === "dark" ? "切换到浅色" : "切换到深色"}
          aria-label="切换主题"
          aria-pressed={theme === "light"}
        >
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
        {!isAutoMode && (
          <button
            type="button"
            className={showTopBarFloatingButton ? "chrome-toggle-button chrome-floating-toggle" : "chrome-toggle-button"}
            onClick={onToggleTopBar}
            aria-label={toggleLabel}
            title={toggleLabel}
          >
            <ToggleIcon size={17} strokeWidth={1.85} />
          </button>
        )}
        </div>
      </div>
      {activeFilters.length > 0 && <div className="active-filters" aria-label="当前筛选条件">
        <span>筛选中</span>
        {tagMenu&&<ContextMenu {...tagMenu} onClose={()=>setTagMenu(undefined)}><TagRows tag={tagMenu.tag} filter={tag=>onQueryChange('标签:"'+tag+'"')}/></ContextMenu>}
        {activeFilters.map((filter) => <button type="button" onContextMenu={e=>{
          const tag=filter.kind==="query"&&query.match(/(?:标签|tag):"([^"]+)"/i)?.[1];
          if(tag){e.preventDefault();setTagMenu({tag,x:e.clientX,y:e.clientY});}
        }} key={`${filter.kind}:${filter.kind === "shape" ? filter.shape : ""}`} onClick={() => onRemoveFilter(filter)} aria-label={`移除筛选：${filter.label}`}>
          {filter.kind === "color" && <i className="active-filter-swatch" style={{ backgroundColor: /^#[0-9a-f]{6}$/i.test(filter.label) ? filter.label : undefined }} aria-hidden="true" />}
          <span className="filter-label">{filter.label}</span><span className="filter-remove-icon" aria-hidden="true">×</span>
        </button>)}
        <button type="button" className="clear-filters" onClick={onClearFilters}>清除全部</button>
      </div>}
    </div>
  );
});
