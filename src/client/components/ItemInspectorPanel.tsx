import { formatBytes } from "../format";
import { SourceCard, SourceForm } from "./Provenance";
import { editBatch, editSingle, type RecordChanges } from "../organize";
import { Bookmark } from "./Bookmark";
import { Check, LoaderCircle, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, batchUpdateItemsMetadata } from "../api";
import { itemDetailsCache } from "../item-details-cache";
import { detectClientMediaTier, mediaUrl } from "../media";
import type { ThumbnailWidth } from "../../server/thumbnail-size";
import { isRenderedPreview } from "../../server/media-types";
import type { BatchMetadataUpdateItem, GalleryItem, ItemDetails, MediaAccess, TagSummary } from "../types";
import { StarRatingInput } from "./StarRatingInput";
import { TagChipsEditor } from "./TagChipsEditor";

interface ItemInspectorPanelProps {
  itemIds: string[];
  itemsById: ReadonlyMap<string, GalleryItem>;
  mediaAccess: MediaAccess | null;
  thumbnailWidth?: ThumbnailWidth | null;
  supportsThumbnailVariants?: boolean;
  isAdmin: boolean;
  profileId: string;
  allTags: TagSummary[];
  onNeedTags?: () => void;
  onClose: () => void;
  onMove?: () => void;
  onSelectFolder: (folderId: string) => void;
  onSelectTag: (tag: string) => void;
  record: RecordChanges;
  onEditing: (busy: boolean) => void;
  onSingleUpdated: (updated: ItemDetails, meta?: { tagsChanged?: boolean }) => void;
  onBatchUpdated: (updated: BatchMetadataUpdateItem[], meta?: { tagsChanged?: boolean }) => void;
  onNotify: (kind: "success" | "error", message: string) => void;
}

export function ItemInspectorPanel({
  itemIds,
  itemsById,
  mediaAccess,
  thumbnailWidth = null,
  supportsThumbnailVariants = true,
  isAdmin,
  profileId,
  allTags,
  onNeedTags,
  onClose,
  onMove,
  onSelectFolder,
  onSelectTag,
  record, onEditing, onSingleUpdated,
  onBatchUpdated,
  onNotify,
}: ItemInspectorPanelProps) {
  const isEmpty = itemIds.length === 0;
  const isBatch = itemIds.length > 1;
  const singleId = itemIds.length === 1 ? itemIds[0]! : null;

  // Single item state
  const [details, setDetails] = useState<ItemDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const loadRequestRef = useRef(0);
  const commitInFlightRef = useRef(false);
  const activeSingleIdRef = useRef<string | null>(singleId);
  activeSingleIdRef.current = singleId;

  // Batch edit state
  const [batchAddTags, setBatchAddTags] = useState<string[]>([]);
  const [batchRemoveTags, setBatchRemoveTags] = useState<string[]>([]);
  const [batchAnnotation, setBatchAnnotation] = useState("");
  const [batchAnnotationMode, setBatchAnnotationMode] = useState<"replace" | "append">("replace");

  const loadAbortRef = useRef<AbortController | null>(null);
  const mediaTier = detectClientMediaTier();
  const matchedThumb = (id: string, mtime: number, cap?: string) => {
    const base = mediaUrl(id, mtime, "thumbnail", mediaAccess, undefined, mediaTier, thumbnailWidth, supportsThumbnailVariants);
    return cap && isRenderedPreview(cap as Parameters<typeof isRenderedPreview>[0]) ? `${base}&design=1` : base;
  };
  const loadSingle = useCallback(async (id: string) => {
    const requestId = ++loadRequestRef.current;
    loadAbortRef.current?.abort();
    const cached = itemDetailsCache.get(id);
    if (cached) {
      setDetails(cached);
      setAnnotationDraft(cached.annotation);
      setLoadError("");
      setSaveError("");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setLoadError("");
    setSaveError("");
    try {
      const response = await api<ItemDetails>(`/api/items/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (loadRequestRef.current !== requestId || controller.signal.aborted) return;
      itemDetailsCache.set(response.id, response);
      setDetails(response);
      setAnnotationDraft(response.annotation);
    } catch (error) {
      if (loadRequestRef.current !== requestId || controller.signal.aborted) return;
      setLoadError(error instanceof Error ? error.message : "无法读取素材信息");
      setDetails(null);
    } finally {
      if (loadRequestRef.current === requestId) {
        loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => () => {
    loadAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    setSavedAt(null);
    if (singleId) {
      void loadSingle(singleId);
    } else {
      loadRequestRef.current += 1;
      setDetails(null);
      setLoading(false);
      setLoadError("");
      setSaveError("");
    }
  }, [loadSingle, singleId, itemIds.length]);

  const commitSingle = async (patch: {
    tags?: string[];
    rating?: number;
    annotation?: string;
    sourceUrl?: string;
    provenance?: ItemDetails["provenance"];
  }): Promise<boolean> => {
    if (!isAdmin || !singleId || !details || details.id !== singleId || commitInFlightRef.current) return false;
    const targetId = singleId;
    commitInFlightRef.current = true;
    onEditing(true);
    setSaving(true);
    setSaveError("");
    try {
      const updated = await editSingle(targetId, patch, profileId, record, details);
      itemDetailsCache.set(updated.id, updated);
      if (activeSingleIdRef.current === targetId) {
        setDetails(updated);
        setAnnotationDraft(updated.annotation);
        setSavedAt(Date.now());
      }
      onSingleUpdated(updated, { tagsChanged: patch.tags !== undefined });
      return true;
    } catch (error) {
      if (activeSingleIdRef.current === targetId) {
        const message = error instanceof Error ? error.message : "保存失败";
        setSaveError(message);
        onNotify("error", message);
      }
      return false;
    } finally {
      commitInFlightRef.current = false;
      onEditing(false);
      setSaving(false);
    }
  };

  const commitBatch = async (
    payload: Omit<Parameters<typeof batchUpdateItemsMetadata>[0], "itemIds" | "profileId">,
    successMessage: string,
    onSuccess?: () => void,
  ): Promise<boolean> => {
    if (!isAdmin || itemIds.length === 0 || commitInFlightRef.current) return false;
    commitInFlightRef.current = true;
    onEditing(true);
    setSaving(true);
    setSaveError("");
    try {
      const response = await editBatch({
        itemIds,
        profileId,
        ...payload,
      }, record);
      if (response.items.length > 0) {
        onBatchUpdated(response.items, {
          tagsChanged: Boolean(
            payload.addTags?.length ||
            payload.removeTags?.length ||
            payload.setTags !== undefined,
          ),
        });
      }
      if (payload.strategy) {
        const message = [`已更新 ${response.updated} 项素材的来源信息`,
          response.skipped && `跳过 ${response.skipped} 项`, response.failed && `失败 ${response.failed} 项`].filter(Boolean).join("，");
        onNotify(response.failed ? "error" : "success", message);
        if (response.failed || response.partial) return false;
        setSavedAt(Date.now());
        return true;
      }
      if (response.partial) {
        const message = response.error || `部分更新完成：成功 ${response.updated} 项，失败 ${response.failed ?? 0} 项`;
        setSaveError(message);
        onNotify("error", message);
        return false;
      }
      setSavedAt(Date.now());
      onSuccess?.();
      onNotify("success", `${successMessage}（已更新 ${response.updated} 项）`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "批量保存失败";
      setSaveError(message);
      onNotify("error", message);
      return false;
    } finally {
      commitInFlightRef.current = false;
      onEditing(false);
      setSaving(false);
    }
  };

  const previewItems = itemIds.slice(0, 4).map((id) => itemsById.get(id)).filter((item): item is GalleryItem => Boolean(item));

  return (
    <aside className="workspace-inspector" aria-label={isBatch ? "批量编辑素材信息" : isEmpty ? "检查器" : "素材信息面板"}>
      <div className={isBatch ? "lightbox-info-head rights-batch-head" : "lightbox-info-head"}>
        <div><strong>{isBatch ? "批量编辑" : isEmpty ? "检查器" : "素材信息"}</strong>
          {isBatch && <><span className="rights-pill">已选 {itemIds.length} 项</span><div>留空字段将保持原值不变</div></>}
        </div>
        <div className="lightbox-info-head-actions">
          {saving && <span className="inspector-save-badge"><LoaderCircle size={12} className="spin" />保存中</span>}
          {!saving && savedAt && <span className="inspector-save-badge is-saved"><Check size={12} />已保存</span>}
          <button type="button" onClick={onClose} aria-label="关闭右侧信息栏"><X size={17} /></button>
        </div>
      </div>

      {saveError && <div className="inspector-inline-error" role="alert">{saveError}</div>}

      <div className="lightbox-info-body">
        {isEmpty && (
          <div className="inspector-empty-state">
            <strong>未选中素材</strong>
            <span>单击画廊中的素材即可查看与编辑详情</span>
          </div>
        )}
        {!isEmpty && onMove && <button className="inspector-mini-save" type="button" onClick={onMove}>移动到文件夹…</button>}
        {!isBatch && singleId && (
          <>
            {loading && <div className="lightbox-info-loading"><LoaderCircle size={18} className="spin" /><span>正在读取元信息</span></div>}
            {loadError && (
              <div className="lightbox-info-error">
                <span>{loadError}</span>
                <button type="button" onClick={() => void loadSingle(singleId)}>重试</button>
              </div>
            )}
            {details && details.id === singleId && (
              <>
                {isAdmin && details.ext === "url" ? <Bookmark key={details.id + details.sourceUrl} id={details.id} name={details.name} sourceUrl={details.sourceUrl || ""} /> :
                <div className="inspector-thumb-card">
                  <img
                    src={matchedThumb(details.id, details.modificationTime, details.previewCapability)}
                    alt={details.name}
                  />
                  <div className="inspector-thumb-title" title={details.name}>{details.name}</div>
                </div>}
                <section className="inspector-edit-section inspector-rating-section">
                  <h3>星级评分</h3>
                  <StarRatingInput
                    value={details.rating}
                    editable={isAdmin}
                    disabled={saving}
                    onChange={(nextRating) => void commitSingle({ rating: nextRating })}
                  />
                </section>
                <section className="inspector-edit-section">
                  <h3>标签</h3>
                  <TagChipsEditor
                    tags={details.tags}
                    allTags={allTags}
                    onNeedTags={onNeedTags}
                    editable={isAdmin}
                    disabled={saving}
                    onSelectTag={onSelectTag}
                    onChange={(nextTags) => void commitSingle({ tags: nextTags })}
                  />
                </section>
                {(isAdmin || details.annotation) && (
                  <section className="inspector-edit-section">
                    <div className="inspector-section-head">
                      <h3>备注</h3>
                      {isAdmin && annotationDraft !== details.annotation && (
                        <button
                          type="button"
                          className="inspector-mini-save"
                          disabled={saving}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void commitSingle({ annotation: annotationDraft })}
                        >
                          保存
                        </button>
                      )}
                    </div>
                    {isAdmin ? (
                      <textarea
                        className="inspector-textarea"
                        rows={3}
                        value={annotationDraft}
                        disabled={saving}
                        placeholder="添加备注…"
                        aria-label="素材备注"
                        onChange={(event) => setAnnotationDraft(event.target.value)}
                        onBlur={() => {
                          if (annotationDraft !== details.annotation) {
                            void commitSingle({ annotation: annotationDraft });
                          }
                        }}
                        onKeyDown={(event) => {
                          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                            event.preventDefault();
                            if (annotationDraft !== details.annotation) {
                              void commitSingle({ annotation: annotationDraft });
                            }
                          }
                        }}
                      />
                    ) : (
                      <p>{details.annotation}</p>
                    )}
                  </section>
                )}
                {(isAdmin || details.sourceUrl) && <SourceCard key={details.id} item={details} admin={isAdmin}
                  saving={saving} notify={onNotify} save={(sourceUrl, provenance) => commitSingle({sourceUrl, provenance})}/>}
                <dl className="lightbox-info-grid">
                  <div><dt>格式</dt><dd>{details.ext.toUpperCase()}</dd></div>
                  <div><dt>类型</dt><dd>{details.mediaType}</dd></div>
                  <div><dt>尺寸</dt><dd>{details.width} × {details.height}</dd></div>
                  <div><dt>文件大小</dt><dd>{formatBytes(details.size) || "—"}</dd></div>
                </dl>
                {details.folders.length > 0 && (
                  <section>
                    <h3>所在文件夹</h3>
                    <div className="lightbox-info-folders">
                      {details.folders.map((folder, index) => {
                        const folderId = details.folderIds[index];
                        return folderId
                          ? <button type="button" key={`${folderId}-${folder}`} onClick={() => onSelectFolder(folderId)}>{folder}</button>
                          : <p key={folder}>{folder}</p>;
                      })}
                    </div>
                  </section>
                )}
              </>
            )}
          </>
        )}

        {isBatch && (
          <>
            {isAdmin && <SourceForm key={`${itemIds.length}:${itemIds[0] ?? ""}:${itemIds[itemIds.length - 1] ?? ""}`} count={itemIds.length} saving={saving}
              save={(sourceUrl, provenance, overwrite) => commitBatch({
                sourceUrl: sourceUrl || undefined,
                provenance: Object.values(provenance).some(Boolean) ? provenance : undefined,
                strategy: overwrite ? "overwrite" : "fill",
              }, "已更新来源信息")}/>}
            <details className="rights-other"><summary>评分、标签与备注</summary>
            <div className="inspector-batch-thumbs">
              {previewItems.map(item => <img key={item.id} src={matchedThumb(item.id, item.modificationTime, item.previewCapability)} alt=""/>)}
            </div>
            <section className="inspector-edit-section inspector-rating-section">
              <h3>批量评分</h3>
              <StarRatingInput
                value={0}
                editable={isAdmin}
                disabled={saving}
                showClear={false}
                ariaLabel="批量设置星级"
                onChange={(nextRating) => void commitBatch({ rating: nextRating }, nextRating > 0 ? `已设为 ${nextRating} 星` : "已清除星级")}
              />
              <button
                type="button"
                className="inspector-secondary-button"
                disabled={!isAdmin || saving}
                onClick={() => void commitBatch({ rating: 0 }, "已清除星级")}
              >
                清除全部星级
              </button>
            </section>

            <section className="inspector-edit-section">
              <h3>批量添加标签</h3>
              <TagChipsEditor
                tags={batchAddTags}
                allTags={allTags}
                onNeedTags={onNeedTags}
                editable={isAdmin}
                disabled={saving}
                placeholder="输入要添加的标签并回车…"
                onChange={setBatchAddTags}
              />
              <button
                type="button"
                className="inspector-primary-button"
                disabled={!isAdmin || saving || batchAddTags.length === 0}
                onClick={() => void commitBatch(
                  { addTags: batchAddTags },
                  `已添加 ${batchAddTags.length} 个标签`,
                  () => setBatchAddTags([]),
                )}
              >
                添加标签到 {itemIds.length} 项
              </button>
            </section>

            <section className="inspector-edit-section">
              <h3>批量移除标签</h3>
              <TagChipsEditor
                tags={batchRemoveTags}
                allTags={allTags}
                onNeedTags={onNeedTags}
                editable={isAdmin}
                disabled={saving}
                placeholder="输入要移除的标签并回车…"
                onChange={setBatchRemoveTags}
              />
              <button
                type="button"
                className="inspector-secondary-button"
                disabled={!isAdmin || saving || batchRemoveTags.length === 0}
                onClick={() => void commitBatch(
                  { removeTags: batchRemoveTags },
                  `已移除 ${batchRemoveTags.length} 个标签`,
                  () => setBatchRemoveTags([]),
                )}
              >
                从 {itemIds.length} 项移除标签
              </button>
            </section>

            <section className="inspector-edit-section">
              <div className="inspector-section-head">
                <h3>批量修改备注</h3>
                <div className="inspector-mode-toggle" role="radiogroup" aria-label="备注修改方式">
                  <button
                    type="button"
                    className={batchAnnotationMode === "replace" ? "is-active" : ""}
                    onClick={() => setBatchAnnotationMode("replace")}
                  >
                    覆盖
                  </button>
                  <button
                    type="button"
                    className={batchAnnotationMode === "append" ? "is-active" : ""}
                    onClick={() => setBatchAnnotationMode("append")}
                  >
                    追加
                  </button>
                </div>
              </div>
              <textarea
                className="inspector-textarea"
                rows={3}
                value={batchAnnotation}
                disabled={!isAdmin || saving}
                placeholder={batchAnnotationMode === "append" ? "输入要追加的备注内容…" : "输入新备注（留空可清空备注）…"}
                aria-label="批量备注内容"
                onChange={(event) => setBatchAnnotation(event.target.value)}
              />
              <button
                type="button"
                className="inspector-primary-button"
                disabled={!isAdmin || saving || (batchAnnotationMode === "append" && !batchAnnotation.trim())}
                onClick={() => void commitBatch(
                  { annotation: batchAnnotation, annotationMode: batchAnnotationMode },
                  batchAnnotationMode === "append" ? "已追加备注" : "已更新备注",
                  () => setBatchAnnotation(""),
                )}
              >
                {batchAnnotationMode === "append" ? "追加备注" : "应用备注"}
              </button>
            </section>

            </details>
          </>
        )}
      </div>
    </aside>
  );
}
