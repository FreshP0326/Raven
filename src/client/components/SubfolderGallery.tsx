import { ChevronDown, Folder as FolderIcon, Layers3 } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Folder } from "../types";
import type { MediaAccess } from "../types";
import { detectClientMediaTier, mediaUrl, type MediaTier } from "../media";
import { dragCarriesInternalMove } from "../drag-move";
import type { InternalDrag, MoveDrop, StartInternalDrag } from "../drag-move";

interface SubfolderGalleryProps {
  folders: Folder[];
  showAll: boolean;
  onShowAllChange: (showAll: boolean) => void;
  onSelect: (id: string) => void;
  mediaAccess: MediaAccess | null;
  dragActive: boolean;
  forbiddenIds: ReadonlySet<string>;
  onFolderDragStart: StartInternalDrag | null;
  onFolderDragEnd: (() => void) | null;
  onMoveDrop: MoveDrop;
}

const VIRTUALIZE_SUBFOLDER_THRESHOLD = 60;
const CARD_WIDTH = 116;
const CARD_HEIGHT = 112;
const CARD_GAP = 8;

const FolderCover = memo(function FolderCover({ folder, mediaAccess, mediaTier }: { folder: Folder; mediaAccess: MediaAccess | null; mediaTier: MediaTier }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [folder.coverItemId, mediaAccess?.token]);
  if (!folder.coverItemId || failed) {
    return <div className="subfolder-cover fallback"><FolderIcon size={25} strokeWidth={1.35} /></div>;
  }
  return (
    <div className="subfolder-cover">
      <img src={mediaUrl(folder.coverItemId, 0, "thumbnail", mediaAccess, undefined, mediaTier)} alt="" draggable={false} loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </div>
  );
});

const SubfolderCard = memo(function SubfolderCard({ folder, mediaAccess, mediaTier, canDrag, dragActive, forbidden, onSelect, onFolderDragStart, onFolderDragEnd, onMoveDrop, style }: {
  folder: Folder;
  mediaAccess: MediaAccess | null;
  mediaTier: MediaTier;
  canDrag: boolean;
  dragActive: boolean;
  forbidden: boolean;
  onSelect: (id: string) => void;
  onFolderDragStart: StartInternalDrag | null;
  onFolderDragEnd: (() => void) | null;
  onMoveDrop: MoveDrop;
  style?: React.CSSProperties;
}) {
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if (!dragActive) setHover(false);
  }, [dragActive]);
  const allowDrop = dragActive && !forbidden;
  return (
    <button
      className={`subfolder-card ${hover ? (forbidden ? "is-drop-forbidden" : "is-drop-target") : ""}`}
      style={style}
      onClick={() => onSelect(folder.id)}
      title={folder.path ?? folder.name}
      draggable={canDrag || undefined}
      onDragStart={canDrag && onFolderDragStart ? (event) => {
        const drag: InternalDrag = { kind: "folder", folderId: folder.id };
        if (!onFolderDragStart(drag, event.dataTransfer)) event.preventDefault();
      } : undefined}
      onDragEnd={onFolderDragEnd ?? undefined}
      onDragEnter={(event: DragEvent<HTMLButtonElement>) => { if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); setHover(true); }}
      onDragOver={(event: DragEvent<HTMLButtonElement>) => {
        if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = allowDrop ? "move" : "none";
      }}
      onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setHover(false); }}
      onDrop={(event: DragEvent<HTMLButtonElement>) => {
        if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return;
        event.preventDefault();
        event.stopPropagation();
        setHover(false);
        onMoveDrop(folder.id, event.dataTransfer);
      }}
    >
      <FolderCover folder={folder} mediaAccess={mediaAccess} mediaTier={mediaTier} />
      <span className="subfolder-name">{folder.name}</span>
      <small>{(folder.totalCount ?? folder.itemCount ?? 0).toLocaleString()} 个文件</small>
    </button>
  );
});

export const SubfolderGallery = memo(function SubfolderGallery({ folders, showAll, onShowAllChange, onSelect, mediaAccess, dragActive, forbiddenIds, onFolderDragStart, onFolderDragEnd, onMoveDrop }: SubfolderGalleryProps) {
  const [collapsed, setCollapsed] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const mediaTier = detectClientMediaTier(gridWidth || undefined);
  const canDrag = Boolean(onFolderDragStart);
  const folded = collapsed && !showAll;
  const virtualized = !folded && folders.length > VIRTUALIZE_SUBFOLDER_THRESHOLD;

  useLayoutEffect(() => {
    if (!virtualized || !showAll) return;
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setGridWidth((prev) => (prev === el.clientWidth ? prev : el.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showAll, virtualized]);

  const cols = showAll ? Math.max(1, Math.floor(((gridWidth || 720) + CARD_GAP) / (CARD_WIDTH + CARD_GAP))) : 1;
  const rowCount = showAll ? Math.ceil(folders.length / cols) : folders.length;
  const virtualizer = useVirtualizer({
    count: virtualized ? rowCount : 0,
    horizontal: !showAll,
    getScrollElement: () => gridRef.current,
    estimateSize: () => (showAll ? CARD_HEIGHT + CARD_GAP : CARD_WIDTH + CARD_GAP),
    overscan: 4,
    initialRect: { width: 720, height: 480 },
  });

  // Keep a stable collapsed snapshot so a folder collapse during a drag does not
  // hide the drop targets the user is aiming at.
  const wasCollapsed = useRef(false);
  useEffect(() => {
    if (dragActive) {
      wasCollapsed.current = collapsed;
      setCollapsed(false);
    } else if (wasCollapsed.current) {
      setCollapsed(true);
      wasCollapsed.current = false;
    }
    // Only react to drag boundaries; `collapsed` reads the value at drag start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragActive]);
  if (folders.length === 0) return null;

  const heading = (
    <>
      <span id="subfolder-heading">子文件夹</span>
      <small>{folders.length.toLocaleString()}</small>
    </>
  );
  return (
    <section className={`subfolder-section ${showAll ? "is-full" : folded ? "is-collapsed" : ""}`} aria-labelledby="subfolder-heading">
      <div className="subfolder-heading-row">
        {showAll ? <div className="subfolder-heading">{heading}</div> : (
          <button className="subfolder-heading" onClick={() => setCollapsed(value => !value)} aria-expanded={!collapsed}>
            <ChevronDown size={15} />
            {heading}
          </button>
        )}
        <button type="button" className="subfolder-view-all" onClick={() => onShowAllChange(!showAll)}>
          {showAll ? "← 返回素材" : "查看全部 →"}
        </button>
      </div>
      {!folded && (
        virtualized ? (
          <div
            ref={gridRef}
            className="subfolder-grid"
            style={{ position: "relative" }}
          >
            <div
              style={showAll
                ? { position: "relative", width: "100%", height: virtualizer.getTotalSize() }
                : { position: "relative", width: virtualizer.getTotalSize(), height: CARD_HEIGHT }}
            >
              {virtualizer.getVirtualItems().map((entry) => {
                if (!showAll) {
                  const folder = folders[entry.index];
                  if (!folder) return null;
                  return (
                    <SubfolderCard
                      key={folder.id}
                      folder={folder}
                      mediaAccess={mediaAccess}
                      mediaTier={mediaTier}
                      canDrag={canDrag}
                      dragActive={dragActive}
                      forbidden={forbiddenIds.has(folder.id)}
                      onSelect={onSelect}
                      onFolderDragStart={onFolderDragStart}
                      onFolderDragEnd={onFolderDragEnd}
                      onMoveDrop={onMoveDrop}
                      style={{ position: "absolute", left: 0, top: 0, transform: `translateX(${entry.start}px)` }}
                    />
                  );
                }
                const startIdx = entry.index * cols;
                return (
                  <div
                    key={entry.key}
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      top: 0,
                      display: "flex",
                      gap: CARD_GAP,
                      transform: `translateY(${entry.start}px)`,
                    }}
                  >
                    {folders.slice(startIdx, startIdx + cols).map((folder) => (
                      <SubfolderCard
                        key={folder.id}
                        folder={folder}
                        mediaAccess={mediaAccess}
                        mediaTier={mediaTier}
                        canDrag={canDrag}
                        dragActive={dragActive}
                        forbidden={forbiddenIds.has(folder.id)}
                        onSelect={onSelect}
                        onFolderDragStart={onFolderDragStart}
                        onFolderDragEnd={onFolderDragEnd}
                        onMoveDrop={onMoveDrop}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="subfolder-grid" ref={gridRef}>
            {folders.map((folder) => (
              <SubfolderCard
                key={folder.id}
                folder={folder}
                mediaAccess={mediaAccess}
                mediaTier={mediaTier}
                canDrag={canDrag}
                dragActive={dragActive}
                forbidden={forbiddenIds.has(folder.id)}
                onSelect={onSelect}
                onFolderDragStart={onFolderDragStart}
                onFolderDragEnd={onFolderDragEnd}
                onMoveDrop={onMoveDrop}
              />
            ))}
          </div>
        )
      )}
      {folded && (
        <div className="subfolder-collapsed-summary"><Layers3 size={14} />{folders.length.toLocaleString()} 个子文件夹</div>
      )}
    </section>
  );
});
