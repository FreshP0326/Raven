import { Check, Pencil, Trash2, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  clampMovedRegion,
  clampResizedRegion,
  computeTooltipPlacement,
  isPointAnnotation,
  normalizeDraftRect,
  REGION_ANNOTATION_COLORS,
  type NormalizedPoint,
  type NormalizedRect,
} from "../region-annotations";
import type { RegionAnnotation } from "../types";

interface RegionAnnotationOverlayProps {
  width: number;
  height: number;
  imageTransform: string;
  scale: number;
  mirror?:boolean;
  rotation: number;
  annotations: RegionAnnotation[];
  visible: boolean;
  annotating: boolean;
  isAdmin: boolean;
  highlightedId: string | null;
  onHighlightChange: (id: string | null) => void;
  onCreate: (input: { x: number; y: number; width: number; height: number; note: string; color: string }) => Promise<void>;
  onUpdate: (id: string, patch: Partial<{ x: number; y: number; width: number; height: number; note: string; color: string }>) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

type DragAction =
  | { kind: "draw"; pointerId: number; start: NormalizedPoint }
  | { kind: "move"; pointerId: number; id: string; start: NormalizedPoint; origin: NormalizedRect; moved: boolean }
  | { kind: "resize"; pointerId: number; id: string; start: NormalizedPoint; origin: NormalizedRect; moved: boolean };

export const RegionAnnotationOverlay = memo(function RegionAnnotationOverlay({
  width,
  height,
  imageTransform,
  scale,
  mirror=false,rotation,
  annotations,
  visible,
  annotating,
  isAdmin,
  highlightedId,
  onHighlightChange,
  onCreate,
  onUpdate,
  onDelete,
}: RegionAnnotationOverlayProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [draftRect, setDraftRect] = useState<NormalizedRect | null>(null);
  const [pendingCreate, setPendingCreate] = useState<NormalizedRect | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const [selectedColor, setSelectedColor] = useState<string>(REGION_ANNOTATION_COLORS[0].hex);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [liveOverrides, setLiveOverrides] = useState<Record<string, NormalizedRect>>({});
  const dragRef = useRef<DragAction | null>(null);
  const suppressNextClickRef = useRef(false);

  useEffect(() => {
    setHoveredId(null);
    setDraftRect(null);
    setPendingCreate(null);
    setEditingId(null);
    setLiveOverrides({});
    setErrorMessage(null);
  }, [annotating]);

  const overlayRectRef = useRef<DOMRect | null>(null);
  const moveRafRef = useRef(0);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const placeRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    if (moveRafRef.current) cancelAnimationFrame(moveRafRef.current);
  }, []);

  /**
   * Maps screen pointer coordinates back into normalized [0..1] unrotated image space.
   * Supports 0°/90°/180°/270° Lightbox rotations using the rendered bounding box of the overlay.
   */
  const toNormalizedPoint = useCallback((clientX: number, clientY: number): NormalizedPoint => {
    const el = overlayRef.current;
    if (!el) return { x: 0.5, y: 0.5 };
    const rect = overlayRectRef.current ?? el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    const rx = (mirror?rect.right-clientX:clientX-rect.left) / rect.width;
    const ry = (clientY - rect.top) / rect.height;
    const normRot = ((rotation % 360) + 360) % 360;
    let x = rx;
    let y = ry;
    if (normRot === 90) {
      x = ry;
      y = 1 - rx;
    } else if (normRot === 180) {
      x = 1 - rx;
      y = 1 - ry;
    } else if (normRot === 270) {
      x = 1 - ry;
      y = rx;
    }
    return {
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    };
  }, [rotation,mirror]);

  const handleOverlayPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (saving || !annotating || !isAdmin || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".region-editor-popover")) return;
    event.stopPropagation();
    event.preventDefault();
    overlayRectRef.current = overlayRef.current?.getBoundingClientRect() ?? null;
    const start = toNormalizedPoint(event.clientX, event.clientY);
    setPendingCreate(null);
    setEditingId(null);
    setErrorMessage(null);
    setDraftRect({ x: start.x, y: start.y, width: 0, height: 0 });
    dragRef.current = { kind: "draw", pointerId: event.pointerId, start };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleRegionPointerDown = (
    event: React.PointerEvent<HTMLElement>,
    annotation: RegionAnnotation,
    mode: "move" | "resize",
  ) => {
    if (saving || !annotating || !isAdmin || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    overlayRectRef.current = overlayRef.current?.getBoundingClientRect() ?? null;
    const start = toNormalizedPoint(event.clientX, event.clientY);
    const origin: NormalizedRect = {
      x: annotation.x,
      y: annotation.y,
      width: annotation.width,
      height: annotation.height,
    };
    setErrorMessage(null);
    suppressNextClickRef.current = false;
    dragRef.current = { kind: mode, pointerId: event.pointerId, id: annotation.id, start, origin, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    pendingPointerRef.current = { clientX: event.clientX, clientY: event.clientY };
    if (moveRafRef.current) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = 0;
      const activeDrag = dragRef.current;
      const pt = pendingPointerRef.current;
      if (!activeDrag || !pt) return;
      pendingPointerRef.current = null;
      const current = toNormalizedPoint(pt.clientX, pt.clientY);
      if (activeDrag.kind === "draw") {
        setDraftRect(normalizeDraftRect(activeDrag.start, current));
      } else if (activeDrag.kind === "move") {
        const dx = current.x - activeDrag.start.x;
        const dy = current.y - activeDrag.start.y;
        if (Math.hypot(dx, dy) > 0.004) activeDrag.moved = true;
        const moved = clampMovedRegion(activeDrag.origin, dx, dy);
        setLiveOverrides((prev) => ({ ...prev, [activeDrag.id]: moved }));
      } else if (activeDrag.kind === "resize") {
        const dx = current.x - activeDrag.start.x;
        const dy = current.y - activeDrag.start.y;
        if (Math.hypot(dx, dy) > 0.004) activeDrag.moved = true;
        const resized = clampResizedRegion(
          activeDrag.origin,
          activeDrag.origin.width + dx,
          activeDrag.origin.height + dy,
        );
        setLiveOverrides((prev) => ({ ...prev, [activeDrag.id]: resized }));
      }
    });
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    if (moveRafRef.current) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = 0;
    }
    pendingPointerRef.current = null;
    overlayRectRef.current = null;
    dragRef.current = null;
    setDraftRect(null);
    if (drag.kind === "move" || drag.kind === "resize") {
      setLiveOverrides((prev) => {
        const copy = { ...prev };
        delete copy[drag.id];
        return copy;
      });
    }
  };

  const handlePointerUp = async (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;
    const end = toNormalizedPoint(event.clientX, event.clientY);

    if (drag.kind === "draw") {
      const finalRect = normalizeDraftRect(drag.start, end);
      setDraftRect(null);
      setPendingCreate(finalRect);
      setNoteText("");
      setSelectedColor(REGION_ANNOTATION_COLORS[0].hex);
    } else if (drag.kind === "move") {
      const finalRect = clampMovedRegion(drag.origin, end.x - drag.start.x, end.y - drag.start.y);
      const changed = drag.moved && (Math.abs(finalRect.x - drag.origin.x) > 0.002 || Math.abs(finalRect.y - drag.origin.y) > 0.002);
      if (changed) {
        suppressNextClickRef.current = true;
        try {
          await onUpdate(drag.id, { x: finalRect.x, y: finalRect.y });
        } catch (error) {
          setErrorMessage(error instanceof Error ? error.message : "移动区域批注失败");
        } finally {
          setLiveOverrides((prev) => {
            const copy = { ...prev };
            delete copy[drag.id];
            return copy;
          });
        }
      } else {
        setLiveOverrides((prev) => {
          const copy = { ...prev };
          delete copy[drag.id];
          return copy;
        });
      }
    } else if (drag.kind === "resize") {
      const finalRect = clampResizedRegion(
        drag.origin,
        drag.origin.width + (end.x - drag.start.x),
        drag.origin.height + (end.y - drag.start.y),
      );
      const changed = drag.moved && (Math.abs(finalRect.width - drag.origin.width) > 0.002 || Math.abs(finalRect.height - drag.origin.height) > 0.002);
      if (changed) {
        suppressNextClickRef.current = true;
        try {
          await onUpdate(drag.id, { width: finalRect.width, height: finalRect.height });
        } catch (error) {
          setErrorMessage(error instanceof Error ? error.message : "调整区域大小失败");
        } finally {
          setLiveOverrides((prev) => {
            const copy = { ...prev };
            delete copy[drag.id];
            return copy;
          });
        }
      } else {
        setLiveOverrides((prev) => {
          const copy = { ...prev };
          delete copy[drag.id];
          return copy;
        });
      }
    }
  };

  const startEdit = (annotation: RegionAnnotation) => {
    if (saving) return;
    setPendingCreate(null);
    setEditingId(annotation.id);
    setNoteText(annotation.note);
    setSelectedColor(annotation.color || REGION_ANNOTATION_COLORS[0].hex);
    setErrorMessage(null);
  };

  const closeEditor = () => {
    setPendingCreate(null);
    setEditingId(null);
    setNoteText("");
    setErrorMessage(null);
  };

  const saveEditor = async () => {
    const note = noteText.trim();
    if (saving || !note) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      if (pendingCreate) await onCreate({ ...pendingCreate, note, color: selectedColor });
      else if (editingId) await onUpdate(editingId, { note, color: selectedColor });
      closeEditor();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "保存区域批注失败");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteClick = async (annotationId: string) => {
    if (saving) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      await onDelete(annotationId);
      if (editingId === annotationId) closeEditor();
      onHighlightChange(null);
      setHoveredId(null);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "删除区域批注失败");
    } finally {
      setSaving(false);
    }
  };

  const number = pendingCreate ? annotations.length + 1 : annotations.findIndex(a => a.id === editingId) + 1;
  const editorOpen = number > 0 && width > 0 && height > 0 && (visible || annotating);
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘+Enter" : "Ctrl+Enter";

  useLayoutEffect(() => {
    if (!editorOpen || CSS.supports("field-sizing", "content")) return;
    const input = editorRef.current?.querySelector("textarea");
    if (!input) return;
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  }, [editorOpen, noteText, width]);

  // Measure the transformed selection, but position the editor in unrotated stage coordinates.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const anchor = anchorRef.current;
    const stage = editor?.parentElement;
    if (!editorOpen || !editor || !anchor || !stage) return;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const frame = stage.getBoundingClientRect();
      const zoom = frame.width / stage.clientWidth || 1;
      const w = editor.offsetWidth;
      const h = editor.offsetHeight;
      const left = (box.left - frame.left) / zoom;
      const right = (box.right - frame.left) / zoom;
      const center = (box.top + box.height / 2 - frame.top) / zoom;
      const maxX = stage.clientWidth - w - 10;
      const x = right + 12 <= maxX ? right + 12 : left >= w + 22 ? left - w - 12 : (left + right) / 2;
      const inset = stage.clientHeight >= h + 120 ? 60 : 10;
      editor.style.left = Math.max(10, Math.min(x, maxX)) + "px";
      editor.style.top = Math.max(inset, Math.min(center - h / 2, stage.clientHeight - h - inset)) + "px";
    };
    placeRef.current = place;
    place();
    const observer = new ResizeObserver(place);
    observer.observe(editor);
    observer.observe(stage);
    observer.observe(anchor);
    return () => {
      placeRef.current = null;
      observer.disconnect();
    };
  }, [editorOpen, editingId, pendingCreate]);

  useLayoutEffect(() => {
    placeRef.current?.();
  }, [imageTransform, width, height, annotations]);

  if (width <= 0 || height <= 0 || (!visible && !annotating)) {
    return null;
  }

  // Keep badges/tooltips crisp and readable across zoom levels and rotated fitScales < 1
  const invScale = scale > 0 ? 1 / scale : 1;
  const counterTransform = `${rotation ? `rotate(${-rotation}deg) ` : ""}scale(${invScale})${mirror?" scaleX(-1)":""}`;

  return (
    <>
      <div
        ref={overlayRef}
        className={`region-overlay${annotating ? " is-annotating" : ""}`}
        style={{
          width: `${width}px`,
          height: `${height}px`,
          transform: imageTransform,
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onPointerDown={handleOverlayPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => void handlePointerUp(event)}
        onPointerCancel={handlePointerCancel}
      >
        {annotations.map((annotation, index) => {
          const rect = liveOverrides[annotation.id] ?? {
            x: annotation.x,
            y: annotation.y,
            width: annotation.width,
            height: annotation.height,
          };
          const isPoint = isPointAnnotation(rect);
          const isHovered = hoveredId === annotation.id || highlightedId === annotation.id;
          const isEditing = editingId === annotation.id;
          const placement = computeTooltipPlacement(rect);
          const color = isEditing ? selectedColor : annotation.color || REGION_ANNOTATION_COLORS[0].hex;

          return (
            <div
              key={annotation.id}
              ref={isEditing ? anchorRef : null}
              role="button"
              tabIndex={0}
              aria-label={`批注 #${index + 1}: ${annotation.note || "无内容"}`}
              className={`region-item${isPoint ? " is-point" : " is-box"}${isHovered ? " is-hovered" : ""}${isEditing ? " is-editing" : ""}`}
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: isPoint ? undefined : `${rect.width * 100}%`,
                height: isPoint ? undefined : `${rect.height * 100}%`,
                ["--region-color" as string]: color,
              }}
              onMouseEnter={() => {
                setHoveredId(annotation.id);
                onHighlightChange(annotation.id);
              }}
              onMouseLeave={() => {
                setHoveredId((prev) => (prev === annotation.id ? null : prev));
                onHighlightChange(null);
              }}
              onFocus={() => {
                setHoveredId(annotation.id);
                onHighlightChange(annotation.id);
              }}
              onBlur={() => {
                setHoveredId((prev) => (prev === annotation.id ? null : prev));
                onHighlightChange(null);
              }}
              onPointerDown={(event) => {
                if (annotating && isAdmin) {
                  handleRegionPointerDown(event, annotation, "move");
                } else {
                  event.stopPropagation();
                }
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (suppressNextClickRef.current) {
                  suppressNextClickRef.current = false;
                  return;
                }
                if (annotating && isAdmin) {
                  startEdit(annotation);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (annotating && isAdmin) startEdit(annotation);
                  else setHoveredId((prev) => (prev === annotation.id ? null : annotation.id));
                }
              }}
            >
              <span
                className="region-badge"
                style={{ transform: counterTransform }}
              >
                {index + 1}
              </span>

              {!isPoint && annotating && isAdmin && (
                <span
                  className="region-resize-handle"
                  title="拖拽调整区域大小"
                  onPointerDown={(event) => handleRegionPointerDown(event, annotation, "resize")}
                />
              )}

              {isHovered && !annotating && !editorOpen && (
                <div
                  className={`region-hover-tooltip is-v-${placement.vertical} is-h-${placement.horizontal}`}
                  style={{ transform: counterTransform }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="region-tooltip-head">
                    <span className="region-tooltip-dot" style={{ background: color }} />
                    <strong>批注 #{index + 1}</strong>
                    {isAdmin && (
                      <div className="region-tooltip-actions">
                        <button
                          type="button"
                          onClick={() => startEdit(annotation)}
                          title="编辑批注"
                          aria-label="编辑批注"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          className="is-danger"
                          onClick={() => void handleDeleteClick(annotation.id)}
                          title="删除批注"
                          aria-label="删除批注"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                  <p className="region-tooltip-text">{annotation.note || "（无内容）"}</p>
                </div>
              )}
            </div>
          );
        })}

        {draftRect && (
          <div
            className={`region-draft${isPointAnnotation(draftRect) ? " is-point" : ""}`}
            style={{
              ["--region-color" as string]: REGION_ANNOTATION_COLORS[0].hex,
              left: `${draftRect.x * 100}%`,
              top: `${draftRect.y * 100}%`,
              width: isPointAnnotation(draftRect) ? undefined : `${draftRect.width * 100}%`,
              height: isPointAnnotation(draftRect) ? undefined : `${draftRect.height * 100}%`,
            }}
          />
        )}

        {pendingCreate && (
          <div
            ref={anchorRef}
            className={`region-draft is-pending${isPointAnnotation(pendingCreate) ? " is-point" : ""}`}
            style={{
              left: `${pendingCreate.x * 100}%`,
              top: `${pendingCreate.y * 100}%`,
              width: isPointAnnotation(pendingCreate) ? undefined : `${pendingCreate.width * 100}%`,
              height: isPointAnnotation(pendingCreate) ? undefined : `${pendingCreate.height * 100}%`,
              ["--region-color" as string]: selectedColor,
            }}
          >
            <span className="region-badge" style={{ transform: counterTransform }}>{number}</span>
          </div>
        )}
      </div>

      {errorMessage && !editorOpen && (
        <div
          className="region-inline-error"
          role="alert"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span>{errorMessage}</span>
          <button type="button" onClick={() => setErrorMessage(null)} aria-label="关闭错误提示"><X size={12} /></button>
        </div>
      )}

      {editorOpen && (
        <div
          key={editingId ?? "new"}
          ref={editorRef}
          className="region-editor-popover"
          role="dialog"
          aria-label={editingId ? "区域批注" : "新建批注"}
          style={{ ["--region-color" as string]: selectedColor }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key !== "Tab") event.stopPropagation();
            if (event.nativeEvent.isComposing || saving) return;
            if (event.key === "Escape") {
              event.preventDefault();
              closeEditor();
            } else if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void saveEditor();
            }
          }}
        >
          <div className="region-editor-head">
            <span className="region-editor-number">{number}</span>
            <strong>{editingId ? "区域批注" : "新建批注"}</strong>
            {editingId && (
              <button type="button" className="is-danger" disabled={saving} aria-label="删除批注"
                onClick={() => void handleDeleteClick(editingId)}><Trash2 size={16} /></button>
            )}
            <button type="button" disabled={saving} onClick={closeEditor} aria-label="取消">
              <X size={17} />
            </button>
          </div>
          <textarea
            className="region-editor-input"
            rows={1}
            maxLength={2000}
            aria-label="批注内容"
            placeholder="输入批注…"
            value={noteText}
            readOnly={saving}
            onChange={(event) => setNoteText(event.target.value)}
            autoFocus
          />
          {errorMessage && <div className="region-editor-error" role="alert">{errorMessage}</div>}
          <div className="region-editor-footer">
            <div className="region-color-swatches" role="radiogroup" aria-label="批注颜色">
              {REGION_ANNOTATION_COLORS.map((swatch) => {
                const color = selectedColor === swatch.legacy ? swatch.legacy : swatch.hex;
                return (
                  <button
                    key={swatch.hex}
                    type="button"
                    role="radio"
                    className="region-color-swatch"
                    style={{ ["--swatch" as string]: color }}
                    title={swatch.label}
                    aria-label={swatch.label}
                    aria-checked={selectedColor === color}
                    disabled={saving}
                    onClick={() => setSelectedColor(swatch.hex)}
                  />
                );
              })}
            </div>
            <button type="button" className="region-editor-save" title={shortcut}
              disabled={saving || !noteText.trim()} onClick={() => void saveEditor()}>
              <Check size={14} />保存
            </button>
            <span className="region-editor-shortcut">{shortcut}</span>
          </div>
        </div>
      )}
    </>
  );
});
