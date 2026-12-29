import { Bookmark, Check, Edit3, Plus, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { formatTimecode, sortTimelineBookmarks, TIMELINE_BOOKMARK_COLORS } from "../timeline-bookmarks";
import type { TimelineBookmark } from "../types";

type MarkerProps = {
  bookmarks: TimelineBookmark[];
  duration: number;
  onSeek: (bookmark: TimelineBookmark) => void;
} & ({ kind: "gif"; frames: number } | { kind: "audio" | "video" });

export function TimelineMarkers(props: MarkerProps) {
  const [hoverId, setHoverId] = useState<string | null>(null);
  const { bookmarks, duration, onSeek, kind } = props;
  const hovered = hoverId ? bookmarks.find(b => b.id === hoverId) : undefined;
  if (props.kind === "gif" ? props.frames <= 1 : duration <= 0) return null;

  function position(b: TimelineBookmark) {
    if (props.kind === "gif" && b.frameIndex !== null) return b.frameIndex / (props.frames - 1) * 100;
    return duration > 0 ? b.timeSec / duration * 100 : 0;
  }

  return <>
    {bookmarks.map(b => (
      <button
        key={b.id}
        type="button"
        className="timeline-marker-pin"
        style={{ left: `${Math.max(0, Math.min(100, position(b)))}%`, ["--pin-color" as string]: b.color || "#6ee7b7" }}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); onSeek(b); }}
        onMouseEnter={() => setHoverId(b.id)}
        onMouseLeave={() => setHoverId(id => id === b.id ? null : id)}
        aria-label={kind === "gif" ? `跳转到书签 第 ${(b.frameIndex ?? 0) + 1} 帧`
          : `跳转到书签 ${formatTimecode(b.timeSec, true)}${kind === "audio" ? " " + b.note : ""}`}
      />
    ))}
    {hovered && (
      <div className="timeline-marker-popover" style={{ left: `${Math.max(8, Math.min(92, position(hovered)))}%` }}>
        <strong>
          {kind === "gif" && hovered.frameIndex !== null && `第 ${hovered.frameIndex + 1} 帧 · `}
          {formatTimecode(hovered.timeSec, true)}
          {kind === "video" && hovered.frameIndex !== null && ` · F${hovered.frameIndex + 1}`}
        </strong>
        <span>{hovered.note || "（无批注）"}</span>
      </div>
    )}
  </>;
}

export interface TimelineBookmarkEditorProps {
  timeSec: number;
  frameIndex: number | null;
  initialNote?: string;
  initialColor?: string;
  submitLabel?: string;
  onSubmit: (input: { note: string; color: string }) => Promise<void> | void;
  onCancel: () => void;
}

export function TimelineBookmarkEditor({
  timeSec,
  frameIndex,
  initialNote = "",
  initialColor = TIMELINE_BOOKMARK_COLORS[0].hex,
  submitLabel = "保存书签",
  onSubmit,
  onCancel,
}: TimelineBookmarkEditorProps) {
  const [note, setNote] = useState(initialNote);
  const [color, setColor] = useState(initialColor);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setNote(initialNote);
    setColor(initialColor);
    setError("");
  }, [initialNote, initialColor]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onSubmit({ note: note.trim(), color });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存书签失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="timeline-bookmark-editor"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="timeline-bookmark-editor-meta">
        <Bookmark size={13} style={{ color }} />
        <span className="timeline-bookmark-time">{formatTimecode(timeSec, true)}</span>
        {frameIndex !== null && <span className="timeline-bookmark-frame">第 {frameIndex + 1} 帧</span>}
      </div>
      <input
        type="text"
        className="timeline-bookmark-input"
        value={note}
        autoFocus
        placeholder="输入时间轴书签批注…"
        aria-label="书签批注内容"
        maxLength={500}
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            void handleSave();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="timeline-bookmark-colors" role="radiogroup" aria-label="书签颜色">
        {TIMELINE_BOOKMARK_COLORS.map((swatch) => (
          <button
            key={swatch.hex}
            type="button"
            className={`timeline-color-dot${color === swatch.hex ? " is-selected" : ""}`}
            style={{ background: swatch.hex }}
            title={swatch.label}
            aria-label={swatch.label}
            aria-checked={color === swatch.hex}
            role="radio"
            onClick={() => setColor(swatch.hex)}
          />
        ))}
      </div>
      <div className="timeline-bookmark-editor-actions">
        <button type="button" className="timeline-editor-btn is-primary" disabled={saving} onClick={() => void handleSave()}>
          <Check size={13} />
          <span>{submitLabel}</span>
        </button>
        <button type="button" className="timeline-editor-btn" disabled={saving} onClick={onCancel} aria-label="取消">
          <X size={13} />
        </button>
      </div>
      {error && <div className="timeline-bookmark-error" role="alert">{error}</div>}
    </div>
  );
}

interface TimelineBookmarkStripProps {
  itemId?: string;
  bookmarks: TimelineBookmark[];
  currentTimeSec: number;
  currentFrameIndex?: number | null;
  isAdmin: boolean;
  creating: boolean;
  onStartCreate: () => void;
  onCancelCreate: () => void;
  onCreate: (input: { timeSec: number; frameIndex: number | null; note: string; color: string }) => Promise<void>;
  onUpdate: (bookmarkId: string, patch: Partial<{ note: string; color: string }>) => Promise<void>;
  onDelete: (bookmarkId: string) => Promise<void>;
  onSeek: (bookmark: TimelineBookmark) => void;
}

export function TimelineBookmarkStrip({
  itemId,
  bookmarks,
  currentTimeSec,
  currentFrameIndex = null,
  isAdmin,
  creating,
  onStartCreate,
  onCancelCreate,
  onCreate,
  onUpdate,
  onDelete,
  onSeek,
}: TimelineBookmarkStripProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const sorted = sortTimelineBookmarks(bookmarks);
  const editingBookmark = editingId ? sorted.find((b) => b.id === editingId) ?? null : null;

  useEffect(() => {
    setEditingId(null);
    setDeleteError("");
  }, [itemId]);

  const handleDelete = async (bookmarkId: string) => {
    setDeleteError("");
    try {
      await onDelete(bookmarkId);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "删除书签失败");
    }
  };

  return (
    <div
      className="timeline-bookmark-strip"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {creating && isAdmin && (
        <TimelineBookmarkEditor
          timeSec={currentTimeSec}
          frameIndex={currentFrameIndex}
          onSubmit={async ({ note, color }) => {
            await onCreate({ timeSec: currentTimeSec, frameIndex: currentFrameIndex, note, color });
            onCancelCreate();
          }}
          onCancel={onCancelCreate}
        />
      )}
      {editingBookmark && isAdmin && (
        <TimelineBookmarkEditor
          key={editingBookmark.id}
          timeSec={editingBookmark.timeSec}
          frameIndex={editingBookmark.frameIndex}
          initialNote={editingBookmark.note}
          initialColor={editingBookmark.color}
          submitLabel="更新"
          onSubmit={async ({ note, color }) => {
            await onUpdate(editingBookmark.id, { note, color });
            setEditingId(null);
          }}
          onCancel={() => setEditingId(null)}
        />
      )}
      {deleteError && <div className="timeline-bookmark-error" role="alert">{deleteError}</div>}
      {(sorted.length > 0 || isAdmin) && (
        <div className="timeline-bookmark-list" role="list" aria-label="时间轴书签">
          {sorted.map((entry) => {
            const isNear = Math.abs(entry.timeSec - currentTimeSec) < 0.18;
            return (
              <div
                key={entry.id}
                role="listitem"
                className={`timeline-bookmark-chip${isNear ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  className="timeline-bookmark-chip-main"
                  onClick={() => onSeek(entry)}
                  title={`${formatTimecode(entry.timeSec, true)}${entry.frameIndex !== null ? ` · 第 ${entry.frameIndex + 1} 帧` : ""}${entry.note ? ` · ${entry.note}` : ""}`}
                >
                  <span className="timeline-bookmark-dot" style={{ background: entry.color || "#6ee7b7" }} />
                  <span className="timeline-bookmark-chip-time">{formatTimecode(entry.timeSec, true)}</span>
                  {entry.frameIndex !== null && <span className="timeline-bookmark-chip-frame">F{entry.frameIndex + 1}</span>}
                  {entry.note && <span className="timeline-bookmark-chip-note">{entry.note}</span>}
                </button>
                {isAdmin && (
                  <span className="timeline-bookmark-chip-actions">
                    <button
                      type="button"
                      onClick={() => {
                        onCancelCreate();
                        setEditingId(entry.id);
                      }}
                      title="编辑书签"
                      aria-label="编辑书签"
                    >
                      <Edit3 size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(entry.id)}
                      title="删除书签"
                      aria-label="删除书签"
                    >
                      <Trash2 size={11} />
                    </button>
                  </span>
                )}
              </div>
            );
          })}
          {isAdmin && !creating && (
            <button
              type="button"
              className="timeline-bookmark-add-chip"
              onClick={() => {
                setEditingId(null);
                onStartCreate();
              }}
              title="在当前时间添加书签批注 (B)"
            >
              <Plus size={12} />
              <span>添加书签</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
