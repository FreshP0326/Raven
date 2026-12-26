import { Range } from "./SettingControls";
import { BookmarkPlus, Maximize, Pause, Play, Repeat, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { isEditableElement } from "../shortcuts";
import {
  clampTime,
  findAdjacentBookmark,
  formatTimecode,
  sortTimelineBookmarks,
  stepVideoTime,
  timeToFrameIndex,
  VIDEO_FPS_PRESETS,
} from "../timeline-bookmarks";
import type { TimelineBookmark } from "../types";
import { TimelineBookmarkStrip } from "./TimelineBookmarkBar";

interface VideoTimelinePlayerProps {
  itemId: string;
  src: string;
  poster?: string;
  bookmarks: TimelineBookmark[];
  isAdmin: boolean;
  externalSeek?: { timeSec: number; nonce: number } | null;
  onCreateBookmark: (input: { timeSec: number; frameIndex: number | null; note: string; color: string }) => Promise<void>;
  onUpdateBookmark: (bookmarkId: string, patch: Partial<{ note: string; color: string }>) => Promise<void>;
  onDeleteBookmark: (bookmarkId: string) => Promise<void>;
}

const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, select, input, textarea, [role='slider']") || target.isContentEditable);
}

export const VideoTimelinePlayer = memo(function VideoTimelinePlayer({
  itemId,
  src,
  poster,
  bookmarks,
  isAdmin,
  externalSeek,
  onCreateBookmark,
  onUpdateBookmark,
  onDeleteBookmark,
}: VideoTimelinePlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const trackRectRef = useRef<DOMRect | null>(null);
  const scrubRafRef = useRef(0);
  const pendingPointerXRef = useRef<number | null>(null);
  const currentTimeRef = useRef(0);
  const durationRef = useRef(0);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [fps, setFps] = useState<number>(30);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [volume, setVolume] = useState<number>(1);
  const [muted, setMuted] = useState<boolean>(false);
  const [loop, setLoop] = useState<boolean>(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const [creatingBookmark, setCreatingBookmark] = useState(false);
  const [hoveredBookmark, setHoveredBookmark] = useState<TimelineBookmark | null>(null);
  const [videoError, setVideoError] = useState("");
  const pendingStepTimeRef = useRef<number | null>(null);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    currentTimeRef.current = 0;
    durationRef.current = 0;
    setCreatingBookmark(false);
    setHoveredBookmark(null);
    setVideoError("");
    pendingStepTimeRef.current = null;
    const el = videoRef.current;
    return () => {
      if (scrubRafRef.current) cancelAnimationFrame(scrubRafRef.current);
      if (el) {
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
    };
  }, [itemId]);

  const syncTrackVisual = useCallback((timeSec: number, dur: number) => {
    const ratio = dur > 0 ? Math.max(0, Math.min(1, timeSec / dur)) : 0;
    if (fillRef.current) fillRef.current.style.transform = `scaleX(${ratio})`;
    if (thumbRef.current) thumbRef.current.style.left = `${ratio * 100}%`;
  }, []);

  // Update scrubber bar directly via refs on rAF; throttle React timecode updates to ~5 Hz.
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let lastStateAt = 0;
    const tick = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const video = videoRef.current;
      if (video) {
        currentTimeRef.current = video.currentTime;
        const dur = durationRef.current || video.duration || 0;
        syncTrackVisual(video.currentTime, dur);
        if (now - lastStateAt >= 200) {
          lastStateAt = now;
          setCurrentTime(video.currentTime);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    const onVisibilityChange = () => {
      if (!document.hidden && !rafId) {
        rafId = window.requestAnimationFrame(tick);
      } else if (document.hidden && rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    rafId = window.requestAnimationFrame(tick);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [playing, syncTrackVisual]);

  const seekTo = useCallback((timeSec: number) => {
    const video = videoRef.current;
    if (!video) return;
    const dur = duration || video.duration || 0;
    const target = clampTime(timeSec, dur);
    pendingStepTimeRef.current = null;
    video.currentTime = target;
    currentTimeRef.current = target;
    syncTrackVisual(target, dur);
    setCurrentTime(target);
  }, [duration, syncTrackVisual]);

  useEffect(() => {
    if (!externalSeek) return;
    videoRef.current?.pause();
    seekTo(externalSeek.timeSec);
  }, [externalSeek, seekTo]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    pendingStepTimeRef.current = null;
    if (video.paused) {
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  }, []);

  const stepFrame = useCallback((deltaFrames: number) => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) video.pause();
    const total = duration || video.duration || 0;
    const baseTime = pendingStepTimeRef.current ?? video.currentTime;
    const next = stepVideoTime(baseTime, total, fps, deltaFrames);
    pendingStepTimeRef.current = next;
    video.currentTime = next;
    setCurrentTime(next);
  }, [duration, fps]);

  const jumpBookmark = useCallback((direction: "prev" | "next") => {
    const target = findAdjacentBookmark(bookmarks, currentTimeRef.current, direction);
    if (target) seekTo(target.timeSec);
  }, [bookmarks, seekTo]);

  // Keyboard shortcuts (bubble phase): Space/K play-pause, ,/. frame step, B add bookmark, [ / ] prev/next bookmark
  const onVideoKey = useEffectEvent((event: KeyboardEvent) => {
    if (isEditableElement(event.target) || isInteractiveControl(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "Space" || event.key === "k" || event.key === "K") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === ",") {
      event.preventDefault();
      stepFrame(-1);
    } else if (event.key === ".") {
      event.preventDefault();
      stepFrame(1);
    } else if ((event.key === "b" || event.key === "B") && isAdmin) {
      event.preventDefault();
      videoRef.current?.pause();
      setCreatingBookmark(true);
    } else if (event.key === "[") {
      event.preventDefault();
      jumpBookmark("prev");
    } else if (event.key === "]") {
      event.preventDefault();
      jumpBookmark("next");
    }
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => onVideoKey(event);
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ratioFromPointer = (clientX: number): number => {
    const rect = trackRectRef.current ?? trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const toggleFullscreen = () => {
    const host = containerRef.current;
    if (!host) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void host.requestFullscreen?.().catch(() => undefined);
    }
  };

  const currentFrame = timeToFrameIndex(currentTime, fps);
  const totalFrames = duration > 0 ? Math.max(1, timeToFrameIndex(duration, fps)) : 0;
  const progressPct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const sortedBookmarks = useMemo(() => sortTimelineBookmarks(bookmarks), [bookmarks]);

  return (
    <div
      ref={containerRef}
      className="video-timeline-stage"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="video-viewport" onClick={togglePlay}>
        <video
          ref={videoRef}
          className="lightbox-video"
          src={src}
          poster={poster}
          autoPlay
          loop={loop}
          playsInline
          preload="metadata"
          onLoadedMetadata={(event) => {
            const el = event.currentTarget;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              durationRef.current = el.duration;
              setDuration(el.duration);
            }
            el.playbackRate = playbackRate;
            el.volume = volume;
            el.muted = muted;
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onSeeked={() => { pendingStepTimeRef.current = null; }}
          onTimeUpdate={(event) => {
            if (!playing) setCurrentTime(event.currentTarget.currentTime);
          }}
          onError={() => setVideoError("浏览器无法直接解码当前视频格式，请下载原文件播放")}
        />
        {videoError && <div className="video-player-error" role="alert">{videoError}</div>}
      </div>

      <div className="video-dock">
        <div
          ref={trackRef}
          className="timeline-scrubber"
          role="slider"
          aria-label="视频时间轴"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onPointerEnter={() => {
            trackRectRef.current = trackRef.current?.getBoundingClientRect() ?? null;
          }}
          onPointerDown={(event) => {
            trackRectRef.current = event.currentTarget.getBoundingClientRect();
            event.currentTarget.setPointerCapture(event.pointerId);
            setScrubbing(true);
            const ratio = ratioFromPointer(event.clientX);
            if (duration > 0) seekTo(ratio * duration);
          }}
          onPointerMove={(event) => {
            pendingPointerXRef.current = event.clientX;
            if (!scrubRafRef.current) {
              scrubRafRef.current = requestAnimationFrame(() => {
                scrubRafRef.current = 0;
                const x = pendingPointerXRef.current;
                if (x === null) return;
                const ratio = ratioFromPointer(x);
                setHoverRatio(ratio);
                if (scrubbing && duration > 0) seekTo(ratio * duration);
              });
            }
          }}
          onPointerCancel={() => {
            setScrubbing(false);
            trackRectRef.current = null;
          }}
          onPointerUp={(event) => {
            if (scrubbing) {
              setScrubbing(false);
              try {
                event.currentTarget.releasePointerCapture(event.pointerId);
              } catch { /* ignore */ }
            }
          }}
          onPointerLeave={() => {
            trackRectRef.current = null;
            if (!scrubbing) setHoverRatio(null);
          }}
        >
          <div className="timeline-track-bg">
            <div ref={fillRef} className="timeline-track-fill" style={{ width: "100%", transformOrigin: "left", transform: `scaleX(${progressPct / 100})` }} />
            <div ref={thumbRef} className="timeline-track-thumb" style={{ left: `${progressPct}%` }} />
          </div>

          {hoverRatio !== null && duration > 0 && (
            <div
              className="timeline-hover-tooltip"
              style={{ left: `${Math.max(5, Math.min(95, hoverRatio * 100))}%` }}
            >
              {formatTimecode(hoverRatio * duration, true)} · F{timeToFrameIndex(hoverRatio * duration, fps) + 1}
            </div>
          )}

          {duration > 0 && sortedBookmarks.map((bm) => {
            const pct = Math.max(0, Math.min(100, (bm.timeSec / duration) * 100));
            return (
              <button
                key={bm.id}
                type="button"
                className="timeline-marker-pin"
                style={{ left: `${pct}%`, ["--pin-color" as string]: bm.color || "#6ee7b7" }}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  seekTo(bm.timeSec);
                }}
                onMouseEnter={() => setHoveredBookmark(bm)}
                onMouseLeave={() => setHoveredBookmark((prev) => (prev?.id === bm.id ? null : prev))}
                aria-label={`跳转到书签 ${formatTimecode(bm.timeSec, true)}`}
              />
            );
          })}

          {hoveredBookmark && duration > 0 && (
            <div
              className="timeline-marker-popover"
              style={{ left: `${Math.max(8, Math.min(92, (hoveredBookmark.timeSec / duration) * 100))}%` }}
            >
              <strong>
                {formatTimecode(hoveredBookmark.timeSec, true)}
                {hoveredBookmark.frameIndex !== null ? ` · F${hoveredBookmark.frameIndex + 1}` : ""}
              </strong>
              <span>{hoveredBookmark.note || "（无批注）"}</span>
            </div>
          )}
        </div>

        <div className="video-controls-row">
          <div className="video-controls-left">
            <button type="button" className="media-ctrl-btn is-primary" onClick={togglePlay} title={playing ? "暂停 (Space / K)" : "播放 (Space / K)"} aria-label={playing ? "暂停" : "播放"}>
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button type="button" className="media-ctrl-btn" onClick={() => stepFrame(-1)} title="上一帧 (,)" aria-label="上一帧">
              <SkipBack size={15} />
            </button>
            <button type="button" className="media-ctrl-btn" onClick={() => stepFrame(1)} title="下一帧 (.)" aria-label="下一帧">
              <SkipForward size={15} />
            </button>
            <span className="video-timecode">
              {formatTimecode(currentTime, true)} / {formatTimecode(duration, true)}
            </span>
            <span className="video-frame-counter" title="当前帧 / 估算总帧数">
              F {currentFrame + 1}{totalFrames > 0 ? ` / ${totalFrames}` : ""}
            </span>
          </div>

          <div className="video-controls-right">
            <select
              className="media-rate-select"
              value={fps}
              title="逐帧步进帧率"
              aria-label="帧率"
              onChange={(event) => setFps(Number(event.target.value))}
            >
              {VIDEO_FPS_PRESETS.map((preset) => (
                <option key={preset} value={preset}>{preset} fps</option>
              ))}
            </select>

            <select
              className="media-rate-select"
              value={playbackRate}
              title="播放倍速"
              aria-label="播放倍速"
              onChange={(event) => {
                const next = Number(event.target.value);
                setPlaybackRate(next);
                if (videoRef.current) videoRef.current.playbackRate = next;
              }}
            >
              {PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>{rate}x</option>
              ))}
            </select>

            <button
              type="button"
              className={`media-ctrl-btn${loop ? " is-active" : ""}`}
              onClick={() => setLoop((v) => !v)}
              title="循环播放"
              aria-label="循环播放"
              aria-pressed={loop}
            >
              <Repeat size={15} />
            </button>

            <div className="media-volume-group">
              <button
                type="button"
                className="media-ctrl-btn"
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  if (videoRef.current) videoRef.current.muted = next;
                }}
                aria-label={muted ? "取消静音" : "静音"}
              >
                {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <Range className="media-volume-slider"
                min={0}
                max={1}
                step={0.02}
                value={muted ? 0 : volume}
                aria-label="音量"
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setVolume(next);
                  setMuted(next === 0);
                  if (videoRef.current) {
                    videoRef.current.volume = next;
                    videoRef.current.muted = next === 0;
                  }
                }}
              />
              <output className="pref-pill">{muted ? 0 : Math.round(volume*100)}%</output>
            </div>

            {isAdmin && (
              <button
                type="button"
                className={`media-ctrl-btn${creatingBookmark ? " is-active" : ""}`}
                onClick={() => {
                  videoRef.current?.pause();
                  setCreatingBookmark((v) => !v);
                }}
                title="在当前帧添加书签批注 (B)"
                aria-label="添加时间轴书签"
              >
                <BookmarkPlus size={15} />
              </button>
            )}

            <button type="button" className="media-ctrl-btn" onClick={toggleFullscreen} title="全屏" aria-label="全屏">
              <Maximize size={15} />
            </button>
          </div>
        </div>

        <TimelineBookmarkStrip
          itemId={itemId}
          bookmarks={bookmarks}
          currentTimeSec={currentTime}
          currentFrameIndex={currentFrame}
          isAdmin={isAdmin}
          creating={creatingBookmark}
          onStartCreate={() => {
            videoRef.current?.pause();
            setCreatingBookmark(true);
          }}
          onCancelCreate={() => setCreatingBookmark(false)}
          onCreate={onCreateBookmark}
          onUpdate={onUpdateBookmark}
          onDelete={onDeleteBookmark}
          onSeek={(bm) => {
            videoRef.current?.pause();
            seekTo(bm.timeSec);
          }}
        />
      </div>
    </div>
  );
});
