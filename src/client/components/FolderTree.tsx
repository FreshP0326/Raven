import { memo, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, ReactNode, RefObject } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Folder as FolderIcon, Images, Search, Tag, Trash2, X } from "lucide-react";
import { FolderContext, FolderGlyph } from "./FolderMenu";
import { searchFolders } from "../folder-search";
import { findFolderTrail } from "../folders";
import { dragCarriesInternalMove } from "../drag-move";
import type { InternalDrag, MoveDrop, StartInternalDrag } from "../drag-move";
import type { SidebarDoubleClickAction } from "../ui-preferences";
import type { Folder } from "../types";

interface FolderTreeProps {
  folders: Folder[];
  loadStatus?: ReactNode;
  selected: string | null;
  totalItemCount?: number;
  showCounts?: boolean;
  doubleClickAction?: SidebarDoubleClickAction;
  searchShortcutHint?: string;
  onBlankMenu?: (x: number, y: number) => void;
  onRenameFolder?: (folderId: string, nextName: string) => Promise<void>;
  onSelect: (id: string | null) => void;
  showTrash?: boolean;
  trashSelected?: boolean;
  trashCount?: number;
  onSelectTrash?: () => void;
  onContextFolder?: (folder: Folder, x: number, y: number, expanded?: boolean) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  dragActive: boolean;
  forbiddenIds: ReadonlySet<string>;
  onFolderDragStart: StartInternalDrag | null;
  onFolderDragEnd: (() => void) | null;
  onMoveDrop: MoveDrop;
  rootAllowDrop: boolean;
  tagCount?: number;
  onOpenTagManager?: () => void;
}

interface FlatFolderRow {
  folder: Folder;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

const VIRTUALIZE_THRESHOLD = 80;

function collectNameCounts(folders: Folder[], counts = new Map<string, number>()): Map<string, number> {
  for (const folder of folders) {
    counts.set(folder.name, (counts.get(folder.name) ?? 0) + 1);
    collectNameCounts(folder.children ?? [], counts);
  }
  return counts;
}

function parentPath(folder: Folder): string {
  const parts = folder.path?.split(" / ") ?? [];
  return parts.slice(0, -1).join(" / ") || "根目录";
}

function folderDisplayCount(folder: Folder): number | undefined {
  if (typeof folder.totalCount === "number") return folder.totalCount;
  if (typeof folder.itemCount === "number") return folder.itemCount;
  return undefined;
}

function flattenExpandedFolders(folders: Folder[], expandedIds: ReadonlySet<string>): FlatFolderRow[] {
  const rows: FlatFolderRow[] = [];
  const visit = (nodes: Folder[], depth: number): void => {
    for (const folder of nodes) {
      const children = folder.children;
      const hasChildren = Boolean(children && children.length > 0);
      const expanded = hasChildren && expandedIds.has(folder.id);
      rows.push({ folder, depth, hasChildren, expanded });
      if (expanded && children) {
        visit(children, depth + 1);
      }
    }
  };
  visit(folders, 0);
  return rows;
}

interface FolderRowProps {
  folder: Folder;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  selected: boolean;
  isContextTarget: boolean;
  isEditing: boolean;
  showCounts: boolean;
  doubleClickAction: SidebarDoubleClickAction;
  canRename: boolean;
  duplicate: boolean;
  dragActive: boolean;
  forbidden: boolean;
  onToggleExpand: (folderId: string) => void;
  onExpand: (folderId: string) => void;
  onStartEdit: (folderId: string) => void;
  onCancelEdit: () => void;
  onCommitRename: (folder: Folder, draftName: string) => Promise<void>;
  onSelect: (id: string) => void;
  onContextFolder?: FolderTreeProps["onContextFolder"];
  onFolderDragStart: StartInternalDrag | null;
  onFolderDragEnd: (() => void) | null;
  onMoveDrop: MoveDrop;
}

const FolderRow = memo(function FolderRow({
  folder,
  depth,
  hasChildren,
  expanded,
  selected,
  isContextTarget,
  isEditing,
  showCounts,
  doubleClickAction,
  canRename,
  duplicate,
  dragActive,
  forbidden,
  onToggleExpand,
  onExpand,
  onStartEdit,
  onCancelEdit,
  onCommitRename,
  onSelect,
  onContextFolder,
  onFolderDragStart,
  onFolderDragEnd,
  onMoveDrop,
}: FolderRowProps) {
  const [hover, setHover] = useState(false);
  const [draftName, setDraftName] = useState(folder.name);
  const [savingRename, setSavingRename] = useState(false);
  const renameSettledRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const expandTimer = useRef<number | null>(null);
  const allowDrop = dragActive && !forbidden;
  const count = folderDisplayCount(folder);

  useEffect(() => {
    if (!isEditing) return;
    renameSettledRef.current = false;
    setDraftName(folder.name);
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [folder.name, isEditing]);

  const clearExpandTimer = useCallback((): void => {
    if (expandTimer.current !== null) {
      window.clearTimeout(expandTimer.current);
      expandTimer.current = null;
    }
  }, []);

  useEffect(() => clearExpandTimer, [clearExpandTimer]);

  useEffect(() => {
    if (!dragActive) {
      setHover(false);
      clearExpandTimer();
    }
  }, [clearExpandTimer, dragActive]);

  const cancelRename = (): void => {
    renameSettledRef.current = true;
    setDraftName(folder.name);
    onCancelEdit();
  };

  const commitRename = async (): Promise<void> => {
    if (renameSettledRef.current || savingRename) return;
    renameSettledRef.current = true;
    const trimmed = draftName.trim();
    onCancelEdit();
    if (!trimmed || trimmed === folder.name || !canRename) return;
    setSavingRename(true);
    try {
      await onCommitRename(folder, trimmed);
    } finally {
      setSavingRename(false);
    }
  };

  return (
    <div
      onContextMenu={onContextFolder ? (event) => {
        if (event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        event.stopPropagation();
        onContextFolder(folder, event.clientX, event.clientY, expanded);
      } : undefined}
      className={`folder-row ${isContextTarget ? "ctx-target" : ""} ${selected ? "is-selected" : ""} ${hover ? (forbidden ? "is-drop-forbidden" : "is-drop-target") : ""}`}
      style={{ paddingLeft: 12 + depth * 14 }}
      draggable={(!isEditing && Boolean(onFolderDragStart)) || undefined}
      onDragStart={onFolderDragStart ? (event: DragEvent<HTMLDivElement>) => {
        const drag: InternalDrag = { kind: "folder", folderId: folder.id };
        if (!onFolderDragStart(drag, event.dataTransfer)) event.preventDefault();
      } : undefined}
      onDragEnd={onFolderDragEnd ?? undefined}
      onDragEnter={(event: DragEvent<HTMLDivElement>) => {
        if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return;
        event.preventDefault();
        setHover(true);
        if (!expanded && hasChildren && expandTimer.current === null) {
          expandTimer.current = window.setTimeout(() => {
            expandTimer.current = null;
            onExpand(folder.id);
          }, 700);
        }
      }}
      onDragOver={(event: DragEvent<HTMLDivElement>) => {
        if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = allowDrop ? "move" : "none";
      }}
      onDragLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setHover(false);
        clearExpandTimer();
      }}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return;
        event.preventDefault();
        event.stopPropagation();
        setHover(false);
        clearExpandTimer();
        onMoveDrop(folder.id, event.dataTransfer);
      }}
    >
      <button
        className={`folder-disclosure ${expanded ? "is-open" : ""}`}
        onClick={() => onToggleExpand(folder.id)}
        aria-label={expanded ? "折叠文件夹" : "展开文件夹"}
        aria-expanded={hasChildren ? expanded : undefined}
        disabled={!hasChildren}
      >
        {hasChildren && <ChevronRight size={13} />}
      </button>
      {isEditing ? (
        <div className="folder-name is-editing">
          <FolderGlyph id={folder.id} />
          <input
            ref={renameInputRef}
            type="text"
            className="folder-rename-input"
            value={draftName}
            aria-label="重命名文件夹"
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void commitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelRename();
              }
            }}
          />
        </div>
      ) : (
        <button
          className="folder-name"
          onClick={() => onSelect(folder.id)}
          onDoubleClick={(event) => {
            event.preventDefault();
            if (doubleClickAction === "rename" && canRename) {
              if (!savingRename) onStartEdit(folder.id);
            } else if (hasChildren) {
              onToggleExpand(folder.id);
            }
          }}
          title={folder.path ?? folder.name}
        >
          <FolderGlyph id={folder.id} />
          <span className="folder-label">
            <span>{folder.name}</span>
            {duplicate && <small>{parentPath(folder)}</small>}
          </span>
          {showCounts && typeof count === "number" && <span className="folder-count">{count.toLocaleString()}</span>}
        </button>
      )}
    </div>
  );
});

const FolderSearchResult = memo(function FolderSearchResult({ folder, path, selected, isContextTarget, showCounts, dragActive, forbidden, onSelect, onContextFolder, onFolderDragStart, onFolderDragEnd, onMoveDrop }: {
  folder: Folder;
  path: string;
  selected: boolean;
  isContextTarget: boolean;
  showCounts: boolean;
  dragActive: boolean;
  forbidden: boolean;
  onSelect: (id: string) => void;
  onContextFolder?: FolderTreeProps["onContextFolder"];
  onFolderDragStart: StartInternalDrag | null;
  onFolderDragEnd: (() => void) | null;
  onMoveDrop: MoveDrop;
}) {
  const [hover, setHover] = useState(false);
  useEffect(() => { if (!dragActive) setHover(false); }, [dragActive]);
  const allowDrop = dragActive && !forbidden;
  const count = folderDisplayCount(folder);
  return (
    <button
      className={`${isContextTarget ? "ctx-target" : ""} ${selected ? "is-selected" : ""} ${hover ? (forbidden ? "is-drop-forbidden" : "is-drop-target") : ""}`}
      type="button"
      onClick={() => onSelect(folder.id)}
      onContextMenu={onContextFolder ? (event) => { if (event.target instanceof HTMLInputElement) return; event.preventDefault(); event.stopPropagation(); onContextFolder(folder, event.clientX, event.clientY); } : undefined}
      title={path}
      draggable={Boolean(onFolderDragStart) || undefined}
      onDragStart={onFolderDragStart ? (event) => {
        const drag: InternalDrag = { kind: "folder", folderId: folder.id };
        if (!onFolderDragStart(drag, event.dataTransfer)) event.preventDefault();
      } : undefined}
      onDragEnd={onFolderDragEnd ?? undefined}
      onDragEnter={(event) => { if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); setHover(true); }}
      onDragOver={(event) => { if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = allowDrop ? "move" : "none"; }}
      onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setHover(false); }}
      onDrop={(event) => { if (!dragActive || !dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); event.stopPropagation(); setHover(false); onMoveDrop(folder.id, event.dataTransfer); }}
    >
      <FolderGlyph id={folder.id} />
      <span><strong>{folder.name}</strong><small>{path}</small></span>
      {showCounts && typeof count === "number" && <b>{count.toLocaleString()}</b>}
    </button>
  );
});

export const FolderTree = memo(function FolderTree({
  onBlankMenu,
  folders,
  loadStatus,
  selected,
  totalItemCount,
  showCounts = true,
  doubleClickAction = "toggle",
  searchShortcutHint = "Ctrl⇧F",
  onRenameFolder,
  onSelect,
  showTrash = false,
  trashSelected = false,
  trashCount,
  onSelectTrash,
  searchInputRef,
  onContextFolder,
  dragActive,
  forbiddenIds,
  onFolderDragStart,
  onFolderDragEnd,
  onMoveDrop,
  rootAllowDrop,
  tagCount,
  onOpenTagManager,
}: FolderTreeProps) {
  const { command, consumeRename, target } = useContext(FolderContext);
  useEffect(() => {
    if (command) setQuery("");
  }, [command]);
  const [query, setQuery] = useState("");
  const [rootHover, setRootHover] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const seenRootIdsRef = useRef<Set<string>>(new Set());
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const folder of folders) {
      seenRootIdsRef.current.add(folder.id);
      if (folder.children?.length) initial.add(folder.id);
    }
    return initial;
  });

  // Expand newly appearing top-level folders once (matching the previous depth < 1 default).
  useEffect(() => {
    const toAdd: string[] = [];
    for (const folder of folders) {
      if (!seenRootIdsRef.current.has(folder.id)) {
        seenRootIdsRef.current.add(folder.id);
        if (folder.children?.length) toAdd.push(folder.id);
      }
    }
    if (toAdd.length === 0) return;
    setExpandedIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of toAdd) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [folders]);

  useEffect(() => {
    if (!command) return;
    setExpandedIds((current) => {
      const next = new Set(current);
      let changed = false;
      for (const id of command.ids) {
        if (command.expand) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        } else if (next.delete(id)) {
          changed = true;
        }
      }
      return changed ? next : current;
    });
    if (command.rename) {
      setEditingId(command.rename);
      consumeRename?.();
    }
  }, [command, consumeRename]);

  const selectedAncestorIds = useMemo(
    () => new Set(findFolderTrail(folders, selected).slice(0, -1).map((folder) => folder.id)),
    [folders, selected],
  );

  useEffect(() => {
    if (selectedAncestorIds.size === 0) return;
    setExpandedIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of selectedAncestorIds) {
        if (!command?.ids.has(id) && !next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [command, selectedAncestorIds]);

  const duplicateNames = useMemo(() => {
    const counts = collectNameCounts(folders);
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  }, [folders]);

  const deferredQuery = useDeferredValue(query);
  const results = useMemo(() => searchFolders(folders, deferredQuery), [deferredQuery, folders]);
  const flatRows = useMemo(() => flattenExpandedFolders(folders, expandedIds), [expandedIds, folders]);

  useEffect(() => {
    if (!dragActive) setRootHover(false);
  }, [dragActive]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const folderListRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const isSearching = Boolean(query.trim());
  const virtualized = !isSearching && flatRows.length > VIRTUALIZE_THRESHOLD;

  useLayoutEffect(() => {
    if (!virtualized) return;
    const listEl = folderListRef.current;
    if (!listEl) return;
    const update = () => setScrollMargin(listEl.offsetTop);
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (observer && scrollerRef.current) observer.observe(scrollerRef.current);
    return () => observer?.disconnect();
  }, [dragActive, showTrash, onOpenTagManager, virtualized]);

  const virtualizer = useVirtualizer({
    count: virtualized ? flatRows.length : 0,
    getScrollElement: () => scrollerRef.current,
    estimateSize: (index) => (duplicateNames.has(flatRows[index]?.folder.name ?? "") ? 38 : 32),
    overscan: 12,
    scrollMargin,
    initialRect: { width: 248, height: 640 },
  });

  useEffect(() => {
    if (!editingId || !virtualized) return;
    const index = flatRows.findIndex((row) => row.folder.id === editingId);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
  }, [editingId, flatRows, virtualized, virtualizer]);

  const selectResult = useCallback((id: string): void => {
    onSelect(id);
    setQuery("");
  }, [onSelect]);

  const handleToggleExpand = useCallback((folderId: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const handleExpand = useCallback((folderId: string) => {
    setExpandedIds((current) => {
      if (current.has(folderId)) return current;
      const next = new Set(current);
      next.add(folderId);
      return next;
    });
  }, []);

  const handleStartEdit = useCallback((folderId: string) => setEditingId(folderId), []);
  const handleCancelEdit = useCallback(() => setEditingId(null), []);
  const onRenameFolderRef = useRef(onRenameFolder);
  onRenameFolderRef.current = onRenameFolder;
  const handleCommitRename = useCallback(async (folder: Folder, trimmed: string) => {
    await onRenameFolderRef.current?.(folder.id, trimmed);
  }, []);

  const canRename = Boolean(onRenameFolder);

  const renderRow = (row: FlatFolderRow) => (
    <FolderRow
      key={row.folder.id}
      folder={row.folder}
      depth={row.depth}
      hasChildren={row.hasChildren}
      expanded={row.expanded}
      selected={selected === row.folder.id}
      isContextTarget={target === row.folder.id}
      isEditing={editingId === row.folder.id}
      showCounts={showCounts}
      doubleClickAction={doubleClickAction}
      canRename={canRename}
      duplicate={duplicateNames.has(row.folder.name)}
      dragActive={dragActive}
      forbidden={forbiddenIds.has(row.folder.id)}
      onToggleExpand={handleToggleExpand}
      onExpand={handleExpand}
      onStartEdit={handleStartEdit}
      onCancelEdit={handleCancelEdit}
      onCommitRename={handleCommitRename}
      onSelect={onSelect}
      onContextFolder={onContextFolder}
      onFolderDragStart={onFolderDragStart}
      onFolderDragEnd={onFolderDragEnd}
      onMoveDrop={onMoveDrop}
    />
  );

  return (
    <nav className="folder-tree" aria-label="素材文件夹">
      <label className="folder-search">
        <Search size={14} />
        <input
          ref={searchInputRef}
          value={query}
          placeholder="搜索文件夹"
          aria-label="搜索文件夹"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && results[0]) selectResult(results[0].folder.id);
            else if (event.key === "Escape") {
              setQuery("");
              event.currentTarget.blur();
            }
          }}
        />
        {query && <button type="button" onClick={() => setQuery("")} aria-label="清除文件夹搜索"><X size={13} /></button>}
        {searchShortcutHint && <kbd>{searchShortcutHint}</kbd>}
      </label>
      <div
        ref={scrollerRef}
        className="folder-tree-content"
        onContextMenu={(e) => {
          if (onBlankMenu && e.target instanceof Element && !e.target.closest("input,button,.folder-row")) {
            e.preventDefault();
            onBlankMenu(e.clientX, e.clientY);
          }
        }}
      >
        {isSearching ? loadStatus ?? (
          results.length > 0 ? (
            <div className="folder-search-results" aria-label="文件夹搜索结果">
              <small>{results.length.toLocaleString()} 个结果</small>
              {results.map(({ folder, path }) => (
                <FolderSearchResult
                  key={folder.id}
                  folder={folder}
                  path={path}
                  selected={selected === folder.id}
                  isContextTarget={target === folder.id}
                  showCounts={showCounts}
                  dragActive={dragActive}
                  forbidden={forbiddenIds.has(folder.id)}
                  onSelect={selectResult}
                  onContextFolder={onContextFolder}
                  onFolderDragStart={onFolderDragStart}
                  onFolderDragEnd={onFolderDragEnd}
                  onMoveDrop={onMoveDrop}
                />
              ))}
            </div>
          ) : <div className="folder-search-empty">没有匹配的文件夹</div>
        ) : (
          <>
            {dragActive && onFolderDragStart && <div
              className={`folder-row folder-drop-root ${rootHover ? (rootAllowDrop ? "is-drop-target" : "is-drop-forbidden") : ""}`}
              role="presentation"
              onDragEnter={(event) => { if (!dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); setRootHover(true); }}
              onDragOver={(event) => { if (!dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = rootAllowDrop ? "move" : "none"; }}
              onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setRootHover(false); }}
              onDrop={(event) => { if (!dragCarriesInternalMove(event.dataTransfer.types)) return; event.preventDefault(); event.stopPropagation(); setRootHover(false); onMoveDrop(null, event.dataTransfer); }}
            >
              <FolderIcon size={15} strokeWidth={1.7} />
              <span className="folder-label"><span>根目录</span><small>拖到此处移到顶层</small></span>
            </div>}
            <button className={`all-items ${selected === null && !trashSelected ? "is-selected" : ""}`} onClick={() => onSelect(null)}>
              <Images size={16} strokeWidth={1.7} />
              <span>所有素材</span>
              {showCounts && typeof totalItemCount === "number" && <span className="folder-count">{totalItemCount.toLocaleString()}</span>}
            </button>
            {showTrash && onSelectTrash && (
              <button type="button" className={`all-items trash-nav-item ${trashSelected ? "is-selected" : ""}`} onClick={onSelectTrash}>
                <Trash2 size={16} strokeWidth={1.7} />
                <span>回收站</span>
                {showCounts && typeof trashCount === "number" && trashCount > 0 && <span className="folder-count">{trashCount.toLocaleString()}</span>}
              </button>
            )}
            {onOpenTagManager && (
              <button type="button" className="all-items tag-manager-nav" onClick={onOpenTagManager}>
                <Tag size={15} strokeWidth={1.7} />
                <span>标签管理</span>
                {showCounts && typeof tagCount === "number" && tagCount > 0 && <span className="folder-count">{tagCount.toLocaleString()}</span>}
              </button>
            )}
            {loadStatus}
            {virtualized ? (
              <div
                ref={folderListRef}
                className="folder-list is-virtualized"
                style={{ height: virtualizer.getTotalSize(), position: "relative" }}
              >
                {virtualizer.getVirtualItems().map((vRow) => {
                  const row = flatRows[vRow.index];
                  if (!row) return null;
                  return (
                    <div
                      key={row.folder.id}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vRow.start - scrollMargin}px)`,
                      }}
                    >
                      {renderRow(row)}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div ref={folderListRef} className="folder-list">
                {flatRows.map(renderRow)}
              </div>
            )}
          </>
        )}
      </div>
    </nav>
  );
});
