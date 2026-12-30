import {ContextMenu,type PointMenu} from "./ContextMenu";
import {TagRows} from "./TagChipsEditor";
import { Check, FolderKanban, LoaderCircle, Pencil, Plus, Search, Tag, Trash2, X } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { createTagGroup, deleteTag, deleteTagGroup, fetchTagsOverview, renameTag, updateTagGroup } from "../api";
import { getTagIndex, matchTopTags, normalizeTagKey, tagCollator, type IndexedTag } from "../tag-index";
import { observeNonZeroRect } from "../virtual-rect";
import type { TagGroup, TagGroupColor, TagsOverviewResponse } from "../types";

const observeTagGridRect = observeNonZeroRect<HTMLDivElement, Element>({ width: 700, height: 500 });

const GROUP_COLORS: Array<{ value: TagGroupColor; label: string; hex: string }> = [
  { value: "red", label: "红", hex: "#ef4444" },
  { value: "orange", label: "橙", hex: "#f97316" },
  { value: "yellow", label: "黄", hex: "#eab308" },
  { value: "green", label: "绿", hex: "#22c55e" },
  { value: "aqua", label: "青", hex: "#06b6d4" },
  { value: "blue", label: "蓝", hex: "#3b82f6" },
  { value: "purple", label: "紫", hex: "#a855f7" },
  { value: "pink", label: "粉", hex: "#ec4899" },
];

function tagGroupColorHex(color?: string): string {
  return GROUP_COLORS.find((entry) => entry.value === color)?.hex ?? "#7a8aa6";
}

function normalizeGroupColor(color?: string): TagGroupColor {
  const found = GROUP_COLORS.find((entry) => entry.value === color);
  return found ? found.value : "blue";
}

interface TagManagerModalProps {
  isAdmin: boolean;
  profileId: string;
  onClose: () => void;
  onSelectTag: (tag: string) => void;
  onSelectUntagged: () => void;
  onTagsLoaded?: (overview: TagsOverviewResponse) => void;
  onTagsMutated: (overview: TagsOverviewResponse) => void;
  onNotify: (kind: "success" | "error", message: string) => void;
}

type GroupScope = { kind: "all" } | { kind: "ungrouped" } | { kind: "group"; id: string };

export function TagManagerModal({
  isAdmin,
  profileId,
  onClose,
  onSelectTag,
  onSelectUntagged,
  onTagsLoaded,
  onTagsMutated,
  onNotify,
}: TagManagerModalProps) {
  const [menu,setMenu]=useState<PointMenu & {tag:string}>();
  const [overview, setOverview] = useState<TagsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [scope, setScope] = useState<GroupScope>({ kind: "all" });
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [sortBy, setSortBy] = useState<"count" | "name">("count");
  const [busy, setBusy] = useState(false);

  // Create / edit group state
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupColor, setNewGroupColor] = useState<TagGroupColor>("blue");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupName, setEditGroupName] = useState("");
  const [editGroupColor, setEditGroupColor] = useState<TagGroupColor>("blue");
  const [groupTagDraft, setGroupTagDraft] = useState("");
  const deferredGroupTagDraft = useDeferredValue(groupTagDraft);

  // Inline tag rename / assign group state
  const [renamingTag, setRenamingTag] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [assigningTag, setAssigningTag] = useState<string | null>(null);

  const overviewRef = useRef<TagsOverviewResponse | null>(null);
  const onTagsLoadedRef = useRef(onTagsLoaded);
  const onTagsMutatedRef = useRef(onTagsMutated);
  overviewRef.current = overview;
  onTagsLoadedRef.current = onTagsLoaded;
  onTagsMutatedRef.current = onTagsMutated;

  const loadOverview = useCallback(async (mutated = false) => {
    setLoading(true);
    setError("");
    try {
      const data = await fetchTagsOverview();
      overviewRef.current = data;
      setOverview(data);
      if (mutated) onTagsMutatedRef.current(data);
      else onTagsLoadedRef.current?.(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取标签数据");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (renamingTag) {
          setRenamingTag(null);
          return;
        }
        if (assigningTag) {
          setAssigningTag(null);
          return;
        }
        if (creatingGroup) {
          setCreatingGroup(false);
          return;
        }
        if (editingGroupId) {
          setEditingGroupId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [assigningTag, creatingGroup, editingGroupId, onClose, renamingTag]);

  const groups = useMemo(() => overview?.groups ?? [], [overview]);
  const allTags = useMemo(() => overview?.tags ?? [], [overview]);
  const tagIndex = useMemo(() => getTagIndex(allTags), [allTags]);

  const { groupsByTag, groupTagKeySets } = useMemo(() => {
    const byTag = new Map<string, TagGroup[]>();
    const keySets = new Map<string, Set<string>>();
    for (const group of groups) {
      const set = new Set<string>();
      for (const tag of group.tags) {
        const key = normalizeTagKey(tag);
        set.add(key);
        const list = byTag.get(key);
        if (list) list.push(group);
        else byTag.set(key, [group]);
      }
      keySets.set(group.id, set);
    }
    return { groupsByTag: byTag, groupTagKeySets: keySets };
  }, [groups]);

  const ungroupedCount = useMemo(() => {
    if (groupsByTag.size === 0) return tagIndex.entries.length;
    let count = 0;
    for (let i = 0; i < tagIndex.entries.length; i += 1) {
      if (!groupsByTag.has(tagIndex.entries[i]!.key)) count += 1;
    }
    return count;
  }, [tagIndex, groupsByTag]);

  const activeGroup = scope.kind === "group" ? groups.find((group) => group.id === scope.id) ?? null : null;

  const visibleTags: readonly IndexedTag[] = useMemo(() => {
    const needle = normalizeTagKey(deferredSearch);
    if (scope.kind === "group" && activeGroup) {
      const countByKey = tagIndex.getCountByKey();
      const items: IndexedTag[] = [];
      for (const tag of activeGroup.tags) {
        const key = normalizeTagKey(tag);
        if (needle && !key.includes(needle)) continue;
        const count = countByKey.get(key) ?? 0;
        items.push({ entry: { tag, count }, tag, count, key });
      }
      items.sort((left, right) => {
        if (sortBy === "name") return tagCollator.compare(left.tag, right.tag);
        return right.count - left.count || tagCollator.compare(left.tag, right.tag);
      });
      return items;
    }
    const ordered = sortBy === "name" ? tagIndex.getSortedByName() : tagIndex.getSortedByCount();
    if (scope.kind === "ungrouped") {
      return ordered.filter((entry) => !groupsByTag.has(entry.key) && (!needle || entry.key.includes(needle)));
    }
    return needle ? ordered.filter((entry) => entry.key.includes(needle)) : ordered;
  }, [activeGroup, deferredSearch, groupsByTag, scope.kind, sortBy, tagIndex]);

  const groupTagOptions = useMemo(
    () => matchTopTags(tagIndex, deferredGroupTagDraft, { mode: "includes", limit: 100 }),
    [deferredGroupTagDraft, tagIndex],
  );

  const gridVisible = !loading && !error && visibleTags.length > 0;
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setGridWidth((prev) => (prev === el.clientWidth ? prev : el.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [gridVisible]);

  const columnCount = Math.max(1, Math.floor(((gridWidth || 700) + 8) / (210 + 8)));
  const rowCount = Math.ceil(visibleTags.length / columnCount);
  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => gridRef.current,
    observeElementRect: observeTagGridRect,
    estimateSize: () => 46,
    measureElement: (el) => {
      const height = el.getBoundingClientRect().height;
      return height > 0 ? height : 46;
    },
    overscan: 8,
    initialRect: { width: 700, height: 500 },
  });
  const activeScopeId = scope.kind === "group" ? scope.id : "";
  const rowVirtualizerRef = useRef(rowVirtualizer);
  rowVirtualizerRef.current = rowVirtualizer;
  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0;
    rowVirtualizerRef.current.scrollToOffset(0);
  }, [scope.kind, activeScopeId, deferredSearch, sortBy]);

  const applyGroupsResponse = (nextGroups: TagGroup[]): void => {
    const current = overviewRef.current;
    if (!current) return;
    const updated = { ...current, groups: nextGroups };
    overviewRef.current = updated;
    setOverview(updated);
    onTagsMutatedRef.current(updated);
  };

  const handleCreateGroup = async (): Promise<void> => {
    const trimmed = newGroupName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const response = await createTagGroup({ name: trimmed, color: newGroupColor, tags: [] }, profileId);
      applyGroupsResponse(response.groups);
      const created = response.groups.find((group) => group.name === trimmed);
      if (created) setScope({ kind: "group", id: created.id });
      setNewGroupName("");
      setCreatingGroup(false);
      onNotify("success", `已创建标签群组“${trimmed}”`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "创建标签群组失败");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGroupEdit = async (groupId: string): Promise<void> => {
    const trimmed = editGroupName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const response = await updateTagGroup(groupId, { name: trimmed, color: editGroupColor }, profileId);
      applyGroupsResponse(response.groups);
      setEditingGroupId(null);
      onNotify("success", `已更新标签群组“${trimmed}”`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "更新标签群组失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteGroup = async (group: TagGroup): Promise<void> => {
    if (busy) return;
    if (!window.confirm(`确定删除标签群组“${group.name}”吗？素材上的标签不会被删除。`)) return;
    setBusy(true);
    try {
      const response = await deleteTagGroup(group.id, profileId);
      applyGroupsResponse(response.groups);
      if (scope.kind === "group" && scope.id === group.id) setScope({ kind: "all" });
      onNotify("success", `已删除标签群组“${group.name}”`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "删除标签群组失败");
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTagInGroup = async (group: TagGroup, tag: string): Promise<void> => {
    if (busy) return;
    const key = normalizeTagKey(tag);
    const exists = group.tags.some((entry) => normalizeTagKey(entry) === key);
    const nextTags = exists
      ? group.tags.filter((entry) => normalizeTagKey(entry) !== key)
      : [...group.tags, tag];
    setBusy(true);
    try {
      const response = await updateTagGroup(group.id, { tags: nextTags }, profileId);
      applyGroupsResponse(response.groups);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "更新标签群组失败");
    } finally {
      setBusy(false);
    }
  };

  const handleAddTagToActiveGroup = async (): Promise<void> => {
    if (!activeGroup || busy) return;
    const trimmed = groupTagDraft.trim();
    if (!trimmed) return;
    if (activeGroup.tags.some((entry) => normalizeTagKey(entry) === normalizeTagKey(trimmed))) {
      setGroupTagDraft("");
      return;
    }
    setBusy(true);
    try {
      const response = await updateTagGroup(activeGroup.id, { tags: [...activeGroup.tags, trimmed] }, profileId);
      applyGroupsResponse(response.groups);
      setGroupTagDraft("");
      onNotify("success", `已将“${trimmed}”加入群组“${activeGroup.name}”`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "添加标签到群组失败");
    } finally {
      setBusy(false);
    }
  };

  const handleRenameTag = async (from: string): Promise<void> => {
    const to = renameDraft.trim();
    if (!to || to === from || busy) {
      setRenamingTag(null);
      return;
    }
    setBusy(true);
    try {
      const result = await renameTag(from, to, profileId);
      setRenamingTag(null);
      await loadOverview(true);
      if (result.partial) {
        onNotify("error", result.error || `标签“${from}”部分重命名：成功 ${result.updated} 项，失败 ${result.failed ?? 0} 项`);
      } else if (result.tagGroupsSynced === false) {
        onNotify("success", `已将 ${result.updated} 项素材的标签重命名为“${to}”（Eagle 运行中，标签群组暂未同步）`);
      } else {
        onNotify("success", `已将标签“${from}”重命名为“${to}”（更新 ${result.updated} 项）`);
      }
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "重命名标签失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTag = async (tag: string, count: number): Promise<void> => {
    if (busy) return;
    if (!window.confirm(`确定从 ${count} 项素材中删除标签“${tag}”吗？此操作无法撤销。`)) return;
    setBusy(true);
    try {
      const result = await deleteTag(tag, profileId);
      await loadOverview(true);
      if (result.partial) {
        onNotify("error", result.error || `标签“${tag}”部分删除：成功 ${result.updated} 项，失败 ${result.failed ?? 0} 项`);
      } else if (result.tagGroupsSynced === false) {
        onNotify("success", `已从 ${result.updated} 项素材删除标签“${tag}”（Eagle 运行中，标签群组暂未同步）`);
      } else {
        onNotify("success", `已删除标签“${tag}”（更新 ${result.updated} 项）`);
      }
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "删除标签失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="app-dialog-backdrop tag-manager-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {menu&&<ContextMenu {...menu} onClose={()=>setMenu(undefined)}>
        <TagRows tag={menu.tag} filter={tag=>{onSelectTag(tag);onClose();}}/>
      </ContextMenu>}
      <section className="tag-manager-modal" role="dialog" aria-modal="true" aria-label="标签管理与标签群组">
        <header className="tag-manager-header">
          <div className="tag-manager-title">
            <Tag size={18} />
            <h2>标签管理</h2>
            {overview && (
              <span className="tag-manager-stats">
                {allTags.length} 个标签 · {overview.totalTaggedItems.toLocaleString()} 项已标签 ·{" "}
                <button
                  type="button"
                  className="tag-untagged-link"
                  onClick={() => {
                    onSelectUntagged();
                    onClose();
                  }}
                >
                  {overview.totalUntaggedItems.toLocaleString()} 项未标签
                </button>
              </span>
            )}
          </div>
          <button type="button" className="tag-manager-close" onClick={onClose} aria-label="关闭标签管理">
            <X size={18} />
          </button>
        </header>

        <div className="tag-manager-body">
          <aside className="tag-groups-sidebar" aria-label="标签群组">
            <div className="tag-groups-section">
              <button
                type="button"
                className={`tag-group-nav-item${scope.kind === "all" ? " is-active" : ""}`}
                onClick={() => setScope({ kind: "all" })}
              >
                <Tag size={14} />
                <span>全部标签</span>
                <em>{allTags.length}</em>
              </button>
              <button
                type="button"
                className={`tag-group-nav-item${scope.kind === "ungrouped" ? " is-active" : ""}`}
                onClick={() => setScope({ kind: "ungrouped" })}
              >
                <FolderKanban size={14} />
                <span>未分组标签</span>
                <em>{ungroupedCount}</em>
              </button>
            </div>

            <div className="tag-groups-divider">
              <span>标签群组 ({groups.length})</span>
              {isAdmin && (
                <button
                  type="button"
                  className="tag-group-create-trigger"
                  onClick={() => {
                    setCreatingGroup((value) => !value);
                    setNewGroupName("");
                  }}
                  title="新建标签群组"
                  aria-label="新建标签群组"
                >
                  <Plus size={14} />
                </button>
              )}
            </div>

            {isAdmin && creatingGroup && (
              <div className="tag-group-editor-card">
                <input
                  type="text"
                  value={newGroupName}
                  placeholder="群组名称…"
                  autoFocus
                  disabled={busy}
                  onChange={(event) => setNewGroupName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreateGroup();
                    if (event.key === "Escape") setCreatingGroup(false);
                  }}
                />
                <div className="tag-color-swatches" role="radiogroup" aria-label="选择群组颜色">
                  {GROUP_COLORS.map((swatch) => (
                    <button
                      key={swatch.value}
                      type="button"
                      className={`tag-color-swatch${newGroupColor === swatch.value ? " is-selected" : ""}`}
                      style={{ background: swatch.hex }}
                      title={swatch.label}
                      aria-label={swatch.label}
                      onClick={() => setNewGroupColor(swatch.value)}
                    />
                  ))}
                </div>
                <div className="tag-group-editor-actions">
                  <button type="button" disabled={busy} onClick={() => setCreatingGroup(false)}>取消</button>
                  <button type="button" className="is-primary" disabled={busy || !newGroupName.trim()} onClick={() => void handleCreateGroup()}>创建</button>
                </div>
              </div>
            )}

            <div className="tag-groups-list">
              {groups.length === 0 && !creatingGroup && (
                <p className="tag-groups-empty">暂无标签群组</p>
              )}
              {groups.map((group) => {
                const isEditing = editingGroupId === group.id;
                if (isEditing) {
                  return (
                    <div key={group.id} className="tag-group-editor-card">
                      <input
                        type="text"
                        value={editGroupName}
                        autoFocus
                        disabled={busy}
                        onChange={(event) => setEditGroupName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void handleSaveGroupEdit(group.id);
                          if (event.key === "Escape") setEditingGroupId(null);
                        }}
                      />
                      <div className="tag-color-swatches">
                        {GROUP_COLORS.map((swatch) => (
                          <button
                            key={swatch.value}
                            type="button"
                            className={`tag-color-swatch${editGroupColor === swatch.value ? " is-selected" : ""}`}
                            style={{ background: swatch.hex }}
                            title={swatch.label}
                            onClick={() => setEditGroupColor(swatch.value)}
                          />
                        ))}
                      </div>
                      <div className="tag-group-editor-actions">
                        <button type="button" disabled={busy} onClick={() => setEditingGroupId(null)}>取消</button>
                        <button type="button" className="is-primary" disabled={busy || !editGroupName.trim()} onClick={() => void handleSaveGroupEdit(group.id)}>保存</button>
                      </div>
                    </div>
                  );
                }
                const isSelected = scope.kind === "group" && scope.id === group.id;
                return (
                  <div key={group.id} className={`tag-group-nav-row${isSelected ? " is-active" : ""}`}>
                    <button
                      type="button"
                      className="tag-group-nav-item"
                      onClick={() => setScope({ kind: "group", id: group.id })}
                    >
                      <span className="tag-group-dot" style={{ background: tagGroupColorHex(group.color) }} />
                      <span>{group.name}</span>
                      <em>{group.tags.length}</em>
                    </button>
                    {isAdmin && (
                      <div className="tag-group-row-actions">
                        <button
                          type="button"
                          title="编辑群组"
                          aria-label={`编辑群组 ${group.name}`}
                          onClick={() => {
                            setEditingGroupId(group.id);
                            setEditGroupName(group.name);
                            setEditGroupColor(normalizeGroupColor(group.color));
                          }}
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          title="删除群组"
                          aria-label={`删除群组 ${group.name}`}
                          onClick={() => void handleDeleteGroup(group)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>

          <div className="tag-manager-content">
            <div className="tag-manager-toolbar">
              <label className="tag-manager-search">
                <Search size={14} />
                <input
                  type="search"
                  value={search}
                  placeholder="筛选标签…"
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <select
                className="tag-manager-sort"
                value={sortBy}
                aria-label="标签排序方式"
                onChange={(event) => setSortBy(event.target.value as "count" | "name")}
              >
                <option value="count">按使用次数</option>
                <option value="name">按名称排序</option>
              </select>
            </div>

            {activeGroup && isAdmin && (
              <div className="tag-group-add-bar">
                <span className="tag-group-dot" style={{ background: tagGroupColorHex(activeGroup.color) }} />
                <strong>{activeGroup.name}</strong>
                <input
                  type="text"
                  list="tag-manager-all-tags"
                  value={groupTagDraft}
                  disabled={busy}
                  placeholder="输入或选择标签加入此群组…"
                  onChange={(event) => setGroupTagDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleAddTagToActiveGroup();
                    }
                  }}
                />
                <datalist id="tag-manager-all-tags">
                  {groupTagOptions.map((entry) => <option key={entry.tag} value={entry.tag} />)}
                </datalist>
                <button type="button" disabled={busy || !groupTagDraft.trim()} onClick={() => void handleAddTagToActiveGroup()}>
                  <Plus size={14} />加入
                </button>
              </div>
            )}

            {loading && (
              <div className="tag-manager-state">
                <LoaderCircle size={20} className="spin" />
                <span>正在加载标签…</span>
              </div>
            )}
            {error && (
              <div className="tag-manager-state is-error">
                <span>{error}</span>
                <button type="button" onClick={() => void loadOverview()}>重试</button>
              </div>
            )}
            {!loading && !error && visibleTags.length === 0 && (
              <div className="tag-manager-state">
                <span>{search.trim() ? "没有匹配的标签" : "当前分类下暂无标签"}</span>
              </div>
            )}

            {gridVisible && (
              <div ref={gridRef} className="tag-cards-grid is-virtualized">
                <div style={{ position: "relative", height: rowVirtualizer.getTotalSize(), width: "100%" }}>
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const start = vRow.index * columnCount;
                    const rowTags = visibleTags.slice(start, start + columnCount);
                    return (
                      <div
                        key={vRow.key}
                        data-index={vRow.index}
                        ref={rowVirtualizer.measureElement}
                        className="tag-cards-row"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                          gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
                        }}
                      >
                        {rowTags.map((entry) => {
                          const memberGroups = groupsByTag.get(entry.key) ?? [];
                          const isRenaming = renamingTag === entry.tag;
                          const isAssigning = assigningTag === entry.tag;
                          return (
                            <div key={entry.tag} className="tag-card">
                              {isRenaming ? (
                                <div className="tag-card-rename">
                                  <input
                                    type="text"
                                    value={renameDraft}
                                    autoFocus
                                    disabled={busy}
                                    onChange={(event) => setRenameDraft(event.target.value)}
                                    onKeyDown={(event) => {
                                      if (event.key === "Enter") void handleRenameTag(entry.tag);
                                      if (event.key === "Escape") setRenamingTag(null);
                                    }}
                                  />
                                  <button type="button" disabled={busy} onClick={() => void handleRenameTag(entry.tag)} aria-label="确认重命名"><Check size={13} /></button>
                                  <button type="button" disabled={busy} onClick={() => setRenamingTag(null)} aria-label="取消重命名"><X size={13} /></button>
                                </div>
                              ) : (
                                <div className="tag-card-main">
                                  <button
                                    type="button"
                                    className={"tag-card-select"+(menu?.tag===entry.tag?" ctx-target":"")}
                                    onContextMenu={e=>{e.preventDefault();setMenu({tag:entry.tag,x:e.clientX,y:e.clientY});}}
                                    onClick={() => {
                                      onSelectTag(entry.tag);
                                      onClose();
                                    }}
                                    title={`按标签搜索：${entry.tag}`}
                                  >
                                    {memberGroups.length > 0 && (
                                      <span className="tag-card-dots">
                                        {memberGroups.slice(0, 3).map((group) => (
                                          <span
                                            key={group.id}
                                            className="tag-group-dot"
                                            style={{ background: tagGroupColorHex(group.color) }}
                                            title={group.name}
                                          />
                                        ))}
                                      </span>
                                    )}
                                    <span className="tag-card-name">{entry.tag}</span>
                                    <em className="tag-card-count">{entry.count}</em>
                                  </button>
                                  {isAdmin && (
                                    <div className="tag-card-actions">
                                      {activeGroup ? (
                                        <button
                                          type="button"
                                          disabled={busy}
                                          title={`从群组“${activeGroup.name}”移除`}
                                          aria-label={`从群组移除 ${entry.tag}`}
                                          onClick={() => void handleToggleTagInGroup(activeGroup, entry.tag)}
                                        >
                                          <X size={12} />
                                        </button>
                                      ) : groups.length > 0 && (
                                        <button
                                          type="button"
                                          disabled={busy}
                                          title="分配标签群组"
                                          aria-label={`为 ${entry.tag} 分配群组`}
                                          onClick={() => setAssigningTag(isAssigning ? null : entry.tag)}
                                        >
                                          <FolderKanban size={12} />
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        disabled={busy}
                                        title="重命名标签"
                                        aria-label={`重命名标签 ${entry.tag}`}
                                        onClick={() => {
                                          setRenamingTag(entry.tag);
                                          setRenameDraft(entry.tag);
                                          setAssigningTag(null);
                                        }}
                                      >
                                        <Pencil size={12} />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        title="从所有素材删除标签"
                                        aria-label={`删除标签 ${entry.tag}`}
                                        onClick={() => void handleDeleteTag(entry.tag, entry.count)}
                                      >
                                        <Trash2 size={12} />
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                              {isAssigning && groups.length > 0 && (
                                <div className="tag-card-group-picker">
                                  {groups.map((group) => {
                                    const checked = groupTagKeySets.get(group.id)?.has(entry.key) ?? false;
                                    return (
                                      <label key={group.id} className="tag-card-group-option">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          disabled={busy}
                                          onChange={() => void handleToggleTagInGroup(group, entry.tag)}
                                        />
                                        <span className="tag-group-dot" style={{ background: tagGroupColorHex(group.color) }} />
                                        <span>{group.name}</span>
                                      </label>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
