import {
  ArrowUp,
  ArrowUpDown,
  Check,
  FolderPlus,
  LayoutGrid,
  ListFilter,
  RefreshCw,
  SquareCheck,
  SquareX,
  Upload,
} from "lucide-react";
import { Divider, Row } from "./ContextMenu";
import type { GalleryDisplayPreferences } from "../gallery-display";
import type { GallerySort, GallerySortOrder, ViewMode } from "../types";
export function CanvasRows(p: {
  display: GalleryDisplayPreferences;
  change: (d: GalleryDisplayPreferences) => void;
  mode: ViewMode;
  layout: (v: ViewMode) => void;
  supportsPublication?: boolean;
  sort: GallerySort;
  order: GallerySortOrder;
  sortBy: (s: GallerySort) => void;
  direction: (o: GallerySortOrder) => void;
  all: () => void;
  clear?: () => void;
  importFiles?: () => void;
  refresh: () => void;
  create?: () => void;
  sync?: () => void;
  scroll: number;
}) {
  return (
    <>
      <Row
        icon={LayoutGrid}
        sub={
          <>
            {(
              [
                ["adaptive", "自适应"],
                ["waterfall", "瀑布流"],
                ["grid", "等高网格"],
                ["list", "列表"],
              ] as const
            ).map(([v, label]) => (
              <Row key={v} active={p.mode === v} icon={p.mode === v ? Check : undefined} run={() => p.layout(v)}>
                {label}
              </Row>
            ))}
          </>
        }
      >
        布局方式
      </Row>
      <Row
        icon={ArrowUpDown}
        sub={
          <>
            {(
              [
                ["newest", "添加日期"],
                ...(p.supportsPublication ? [["published", "发布时间"]] as const : []),
                ["rating", "星级评分"],
                ["size", "文件尺寸"],
                ["random", "随机排序"],
              ] as const
            ).map(([v, label]) => (
              <Row key={v} active={p.sort === v} icon={p.sort === v ? Check : undefined} run={() => p.sortBy(v)}>
                {label}
              </Row>
            ))}
            <Divider />
            <div className="ctx-strip">
              {(["desc", "asc"] as const).map((o) => (
                <button
                  key={o}
                  disabled={p.sort === "random"}
                  aria-pressed={p.order === o}
                  onClick={() => p.direction(o)}
                >
                  {o === "desc" ? "降序 ↓" : "升序 ↑"}
                </button>
              ))}
            </div>
          </>
        }
      >
        排序方式
      </Row>
      <Row
        icon={ListFilter}
        sub={
          <>
            {(
              [
                ["showName", "名称"],
                ["showSubtitle", "简介"],
                ["showExt", "扩展名"],
                ["showAnnotationCount", "标注数"],
              ] as const
            ).map(([key, label]) => (
              <Row
                key={key}
                keep
                icon={p.display[key] ? Check : undefined}
                active={p.display[key]}
                run={() => p.change({ ...p.display, [key]: !p.display[key] })}
              >
                {label}
              </Row>
            ))}
          </>
        }
      >
        显示内容
      </Row>
      <Divider />
      <Row icon={SquareCheck} hint="Ctrl+A" run={p.all}>
        全选当前列表
      </Row>
      <Row icon={SquareX} hint="Ctrl+D" disabled={!p.clear} run={p.clear}>
        取消选择
      </Row>
      <Row icon={Upload} disabled={!p.importFiles} run={p.importFiles}>
        导入素材到当前视图…
      </Row>
      <Divider />
      <Row icon={RefreshCw} hint="F5" run={p.refresh}>
        刷新列表
      </Row>
      {p.create && (
        <Row icon={FolderPlus} hint="Shift+N" run={p.create}>
          新建子文件夹
        </Row>
      )}
      {p.sync && (
        <Row icon={RefreshCw} run={p.sync}>
          立即同步该创作者
        </Row>
      )}
      <Row
        icon={ArrowUp}
        disabled={p.scroll <= 200}
        run={() => document.querySelector(".gallery-scroll")?.scrollTo({ top: 0, behavior: "smooth" })}
      >
        返回顶部
      </Row>
    </>
  );
}
