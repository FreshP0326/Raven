import { BookmarkPlus, LoaderCircle, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { decodeGifFrames, type DecodedGif } from "../gif-decoder";
import { isEditableElement } from "../shortcuts";
import { findAdjacentBookmark, formatTimecode, sortTimelineBookmarks, stepFrameIndex } from "../timeline-bookmarks";
import type { TimelineBookmark } from "../types";
import { TimelineBookmarkStrip } from "./TimelineBookmarkBar";

interface GifFramePlayerProps {
  itemId: string;
  sizeBytes?: number;
  src: string;
  imageTransform: string;
  gridClass: string;
  bookmarks: TimelineBookmark[];
  isAdmin: boolean;
  externalSeek?: { timeSec: number; frameIndex: number | null; nonce: number } | null;
  onCreateBookmark: (input: { timeSec: number; frameIndex: number | null; note: string; color: string }) => Promise<void>;
  onUpdateBookmark: (bookmarkId: string, patch: Partial<{ note: string; color: string }>) => Promise<void>;
  onDeleteBookmark: (bookmarkId: string) => Promise<void>;
  onCanvasReady?: (canvas: HTMLCanvasElement | null) => void;
  onFallbackToNative?: (reason: string) => void;
}

const MAX_GIF_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB safety cap for client-side frame decoding
const GIF_SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const;
const MAX_GIF_CACHE_ENTRIES = 4;
const MAX_GIF_CACHE_BYTES = 128 * 1024 * 1024;
const decodedGifCache = new Map<string, { data: DecodedGif; bytes: number }>();
let decodedGifCacheBytes = 0;

function getCachedGif(key: string): DecodedGif | undefined {
  const entry = decodedGifCache.get(key);
  if (!entry) return undefined;
  decodedGifCache.delete(key);
  decodedGifCache.set(key, entry);
  return entry.data;
}

function setCachedGif(key: string, data: DecodedGif): void {
  const bytes = data.frames.reduce((sum, frame) => sum + frame.rgba.byteLength, 0);
  if (bytes > MAX_GIF_CACHE_BYTES) return;
  const prev = decodedGifCache.get(key);
  if (prev) {
    decodedGifCacheBytes -= prev.bytes;
    decodedGifCache.delete(key);
  }
  while (
    decodedGifCache.size > 0 &&
    (decodedGifCache.size >= MAX_GIF_CACHE_ENTRIES || decodedGifCacheBytes + bytes > MAX_GIF_CACHE_BYTES)
  ) {
    const oldestKey = decodedGifCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = decodedGifCache.get(oldestKey);
    if (oldest) decodedGifCacheBytes -= oldest.bytes;
    decodedGifCache.delete(oldestKey);
  }
  decodedGifCache.set(key, { data, bytes });
  decodedGifCacheBytes += bytes;
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, select, input, textarea, [role='slider']") || target.isContentEditable);
}

export const GifFramePlayer = memo(function GifFramePlayer({
  itemId,
  sizeBytes = 0,
  src,
  imageTransform,
  gridClass,
  bookmarks,
  isAdmin,
  externalSeek,
  onCreateBookmark,
  onUpdateBookmark,
  onDeleteBookmark,
  onCanvasReady,
  onFallbackToNative,
}: GifFramePlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [decoded, setDecoded] = useState<DecodedGif | null>(null);
  const [loading, setLoading] = useState(true);
  const [decodeError, setDecodeError] = useState("");
  const [frameIndex, setFrameIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<number>(1);
  const [scrubbing, setScrubbing] = useState(false);
  const [creatingBookmark, setCreatingBookmark] = useState(false);
  const [hoveredBookmark, setHoveredBookmark] = useState<TimelineBookmark | null>(null);

  useEffect(() => {
    setDecoded(null);
    setLoading(true);
    setDecodeError("");
    setFrameIndex(0);
    setPlaying(true);
    setCreatingBookmark(false);

    const cacheKey = `${itemId}:${src}`;
    const cached = getCachedGif(cacheKey);
    if (cached) {
      setDecoded(cached);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    if (sizeBytes > MAX_GIF_FILE_BYTES) {
      const reason = `GIF 体积超过 ${Math.round(MAX_GIF_FILE_BYTES / 1024 / 1024)} MB，已自动回退为原生动图播放`;
      setLoading(false);
      setDecodeError(reason);
      onFallbackToNative?.(reason);
      return () => controller.abort();
    }

    void (async () => {
      try {
        const response = await fetch(src, { credentials: "same-origin", signal: controller.signal });
        if (!response.ok) throw new Error(`GIF 加载失败 (HTTP ${response.status})`);
        const contentLength = Number(response.headers.get("content-length") ?? "0");
        if (contentLength > MAX_GIF_FILE_BYTES) {
          throw new Error(`GIF 体积超过 ${Math.round(MAX_GIF_FILE_BYTES / 1024 / 1024)} MB，已自动回退为原生动图播放`);
        }
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        if (buffer.byteLength > MAX_GIF_FILE_BYTES) {
          throw new Error(`GIF 体积超过 ${Math.round(MAX_GIF_FILE_BYTES / 1024 / 1024)} MB，已自动回退为原生动图播放`);
        }
        const result = decodeGifFrames(buffer);
        if (result.frames.length === 0) throw new Error("未解析到 GIF 帧");
        setCachedGif(cacheKey, result);
        setDecoded(result);
        setLoading(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        const reason = err instanceof Error ? err.message : "GIF 帧解码失败，已回退为原生播放";
        setLoading(false);
        setDecodeError(reason);
        onFallbackToNative?.(reason);
      }
    })();

    return () => controller.abort();
  }, [itemId, onFallbackToNative, sizeBytes, src]);

  // Report canvas mount/unmount and release backing store when disposed.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!decoded) {
      onCanvasReady?.(null);
      return;
    }
    onCanvasReady?.(canvas);
    return () => {
      onCanvasReady?.(null);
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [decoded, onCanvasReady]);

  // Draw active frame onto canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !decoded) return;
    const frame = decoded.frames[frameIndex];
    if (!frame) return;
    if (canvas.width !== decoded.width || canvas.height !== decoded.height) {
      canvas.width = decoded.width;
      canvas.height = decoded.height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const imageData = new ImageData(frame.rgba as ImageDataArray, frame.width, frame.height);
    ctx.putImageData(imageData, 0, 0);
  }, [decoded, frameIndex]);

  // Playback timer respecting each GIF frame's exact delay and pausing in background tabs.
  useEffect(() => {
    if (!decoded || !playing || decoded.frames.length <= 1) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const current = decoded.frames[frameIndex];
      const delay = Math.max(16, Math.round((current?.delayMs ?? 100) / speed));
      timer = window.setTimeout(() => {
        setFrameIndex((prev) => stepFrameIndex(prev, decoded.frames.length, 1, true));
      }, delay);
    };
    const onVisibilityChange = () => schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule();
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearTimeout(timer);
    };
  }, [decoded, frameIndex, playing, speed]);

  const totalFrames = decoded?.frames.length ?? 0;
  const activeFrame = decoded?.frames[frameIndex] ?? null;
  const currentTimeSec = activeFrame ? activeFrame.startMs / 1000 : 0;
  const totalDurationSec = decoded ? decoded.totalDurationMs / 1000 : 0;

  const stepFrame = useCallback((delta: number) => {
    if (totalFrames <= 0) return;
    setPlaying(false);
    setFrameIndex((prev) => stepFrameIndex(prev, totalFrames, delta, true));
  }, [totalFrames]);

  const jumpToBookmark = useCallback((bm: Pick<TimelineBookmark, "timeSec" | "frameIndex">) => {
    if (!decoded || decoded.frames.length === 0) return;
    setPlaying(false);
    if (bm.frameIndex !== null && bm.frameIndex >= 0 && bm.frameIndex < decoded.frames.length) {
      setFrameIndex(bm.frameIndex);
      return;
    }
    const targetMs = bm.timeSec * 1000;
    let best = 0;
    for (let i = 0; i < decoded.frames.length; i += 1) {
      if (decoded.frames[i].startMs <= targetMs) best = i;
      else break;
    }
    setFrameIndex(best);
  }, [decoded]);

  useEffect(() => {
    if (!externalSeek) return;
    jumpToBookmark(externalSeek);
  }, [externalSeek, jumpToBookmark]);

  // Keyboard shortcuts (bubble phase): Space play/pause, , / . step frame, B add bookmark, [ / ] jump bookmark
  const onGifKey = useEffectEvent((event: KeyboardEvent) => {
    if (isEditableElement(event.target) || isInteractiveControl(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "Space") {
      event.preventDefault();
      setPlaying((v) => !v);
    } else if (event.key === ",") {
      event.preventDefault();
      stepFrame(-1);
    } else if (event.key === ".") {
      event.preventDefault();
      stepFrame(1);
    } else if ((event.key === "b" || event.key === "B") && isAdmin) {
      event.preventDefault();
      setPlaying(false);
      setCreatingBookmark(true);
    } else if (event.key === "[") {
      const target = findAdjacentBookmark(bookmarks, currentTimeSec, "prev", 0.01);
      if (target) {
        event.preventDefault();
        jumpToBookmark(target);
      }
    } else if (event.key === "]") {
      const target = findAdjacentBookmark(bookmarks, currentTimeSec, "next", 0.01);
      if (target) {
        event.preventDefault();
        jumpToBookmark(target);
      }
    }
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => onGifKey(event);
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scrubRectRef = useRef<DOMRect | null>(null);
  const scrubRafRef = useRef(0);
  const pendingFrameRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (scrubRafRef.current) cancelAnimationFrame(scrubRafRef.current);
  }, []);
  const frameFromPointer = (clientX: number): number => {
    const rect = scrubRectRef.current ?? trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || totalFrames <= 1) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(ratio * (totalFrames - 1));
  };

  const progressPct = totalFrames > 1 ? (frameIndex / (totalFrames - 1)) * 100 : 0;
  const sortedBookmarks = useMemo(() => sortTimelineBookmarks(bookmarks), [bookmarks]);

  return (
    <>
      {decoded && (
        <canvas
          ref={canvasRef}
          className={`lightbox-image lightbox-gif-canvas${gridClass} is-loaded`}
          style={{ transform: imageTransform }}
          aria-label="GIF 逐帧画布"
        />
      )}

      <div
        className="gif-frame-dock"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
      >
        {loading && (
          <div className="gif-dock-status">
            <LoaderCircle size={14} className="spin" />
            <span>正在解析 GIF 帧序列…</span>
          </div>
        )}
        {decodeError && <div className="gif-dock-status is-error">{decodeError}</div>}

        {decoded && (
          <>
            <div
              ref={trackRef}
              className="timeline-scrubber"
              role="slider"
              aria-label="GIF 帧时间轴"
              aria-valuemin={1}
              aria-valuemax={Math.max(1, totalFrames)}
              aria-valuenow={frameIndex + 1}
              tabIndex={0}
              onPointerDown={(event) => {
                scrubRectRef.current = event.currentTarget.getBoundingClientRect();
                event.currentTarget.setPointerCapture(event.pointerId);
                setScrubbing(true);
                setPlaying(false);
                setFrameIndex(frameFromPointer(event.clientX));
              }}
              onPointerMove={(event) => {
                if (!scrubbing) return;
                pendingFrameRef.current = frameFromPointer(event.clientX);
                if (!scrubRafRef.current) {
                  scrubRafRef.current = requestAnimationFrame(() => {
                    scrubRafRef.current = 0;
                    if (pendingFrameRef.current !== null) {
                      setFrameIndex(pendingFrameRef.current);
                      pendingFrameRef.current = null;
                    }
                  });
                }
              }}
              onPointerCancel={() => {
                setScrubbing(false);
                scrubRectRef.current = null;
              }}
              onPointerUp={(event) => {
                if (scrubbing) {
                  setScrubbing(false);
                  scrubRectRef.current = null;
                  try {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  } catch { /* ignore */ }
                }
              }}
            >
              <div className="timeline-track-bg">
                <div className="timeline-track-fill" style={{ width: "100%", transformOrigin: "left", transform: `scaleX(${progressPct / 100})` }} />
                <div className="timeline-track-thumb" style={{ left: `${progressPct}%` }} />
              </div>

              {totalFrames > 1 && sortedBookmarks.map((bm) => {
                const pct = bm.frameIndex !== null
                  ? Math.max(0, Math.min(100, (bm.frameIndex / (totalFrames - 1)) * 100))
                  : totalDurationSec > 0
                    ? Math.max(0, Math.min(100, (bm.timeSec / totalDurationSec) * 100))
                    : 0;
                return (
                  <button
                    key={bm.id}
                    type="button"
                    className="timeline-marker-pin"
                    style={{ left: `${pct}%`, ["--pin-color" as string]: bm.color || "#6ee7b7" }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      jumpToBookmark(bm);
                    }}
                    onMouseEnter={() => setHoveredBookmark(bm)}
                    onMouseLeave={() => setHoveredBookmark((prev) => (prev?.id === bm.id ? null : prev))}
                    aria-label={`跳转到书签 第 ${(bm.frameIndex ?? 0) + 1} 帧`}
                  />
                );
              })}

              {hoveredBookmark && (
                <div
                  className="timeline-marker-popover"
                  style={{
                    left: `${Math.max(8, Math.min(92, totalFrames > 1 && hoveredBookmark.frameIndex !== null
                      ? (hoveredBookmark.frameIndex / (totalFrames - 1)) * 100
                      : totalDurationSec > 0
                        ? (hoveredBookmark.timeSec / totalDurationSec) * 100
                        : 50))}%`,
                  }}
                >
                  <strong>
                    {hoveredBookmark.frameIndex !== null ? `第 ${hoveredBookmark.frameIndex + 1} 帧 · ` : ""}
                    {formatTimecode(hoveredBookmark.timeSec, true)}
                  </strong>
                  <span>{hoveredBookmark.note || "（无批注）"}</span>
                </div>
              )}
            </div>

            <div className="gif-controls-row">
              <div className="video-controls-left">
                <button
                  type="button"
                  className="media-ctrl-btn is-primary"
                  onClick={() => setPlaying((v) => !v)}
                  title={playing ? "暂停 (Space)" : "播放 (Space)"}
                  aria-label={playing ? "暂停" : "播放"}
                >
                  {playing ? <Pause size={15} /> : <Play size={15} />}
                </button>
                <button type="button" className="media-ctrl-btn" onClick={() => stepFrame(-1)} title="上一帧 (,)" aria-label="上一帧">
                  <SkipBack size={14} />
                </button>
                <button type="button" className="media-ctrl-btn" onClick={() => stepFrame(1)} title="下一帧 (.)" aria-label="下一帧">
                  <SkipForward size={14} />
                </button>
                <span className="video-frame-counter">
                  第 {frameIndex + 1} / {totalFrames} 帧
                </span>
                <span className="video-timecode">
                  {formatTimecode(currentTimeSec, true)} / {formatTimecode(totalDurationSec, true)}
                </span>
              </div>

              <div className="video-controls-right">
                <select
                  className="media-rate-select"
                  value={speed}
                  aria-label="GIF 播放倍速"
                  onChange={(event) => setSpeed(Number(event.target.value))}
                >
                  {GIF_SPEEDS.map((s) => (
                    <option key={s} value={s}>{s}x</option>
                  ))}
                </select>
                {isAdmin && (
                  <button
                    type="button"
                    className={`media-ctrl-btn${creatingBookmark ? " is-active" : ""}`}
                    onClick={() => {
                      setPlaying(false);
                      setCreatingBookmark((v) => !v);
                    }}
                    title="在当前帧添加书签批注 (B)"
                    aria-label="添加帧书签"
                  >
                    <BookmarkPlus size={15} />
                  </button>
                )}
              </div>
            </div>

            <TimelineBookmarkStrip
              itemId={itemId}
              bookmarks={bookmarks}
              currentTimeSec={currentTimeSec}
              currentFrameIndex={frameIndex}
              isAdmin={isAdmin}
              creating={creatingBookmark}
              onStartCreate={() => {
                setPlaying(false);
                setCreatingBookmark(true);
              }}
              onCancelCreate={() => setCreatingBookmark(false)}
              onCreate={onCreateBookmark}
              onUpdate={onUpdateBookmark}
              onDelete={onDeleteBookmark}
              onSeek={jumpToBookmark}
            />
          </>
        )}
      </div>
    </>
  );
});
