import { Range } from "./SettingControls";
import { BookmarkPlus, LoaderCircle, Music, Pause, Play, Repeat, RotateCcw, RotateCw, Volume2, VolumeX } from "lucide-react";
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { extractWaveformPeaks, generateFallbackWaveform } from "../audio-waveform";
import { isEditableElement } from "../shortcuts";
import { prefersReducedMotion } from "../motion";
import { clampTime, findAdjacentBookmark, formatTimecode, sortTimelineBookmarks } from "../timeline-bookmarks";
import type { TimelineBookmark } from "../types";
import { TimelineBookmarkStrip, TimelineMarkers } from "./TimelineBookmarkBar";

interface AudioWaveformPlayerProps {
  itemId: string;
  title: string;
  ext: string;
  sizeBytes?: number;
  src: string;
  bookmarks: TimelineBookmark[];
  isAdmin: boolean;
  externalSeek?: { timeSec: number; nonce: number } | null;
  onCreateBookmark: (input: { timeSec: number; frameIndex: number | null; note: string; color: string }) => Promise<void>;
  onUpdateBookmark: (bookmarkId: string, patch: Partial<{ note: string; color: string }>) => Promise<void>;
  onDeleteBookmark: (bookmarkId: string) => Promise<void>;
}

const MAX_DECODE_BYTES = 40 * 1024 * 1024; // 40 MiB safety cap for Web Audio full decode
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const MAX_PEAKS_CACHE = 100;
const waveformPeaksCache = new Map<string, { peaks: number[]; duration: number }>();

function getCachedPeaks(key: string): { peaks: number[]; duration: number } | undefined {
  const entry = waveformPeaksCache.get(key);
  if (!entry) return undefined;
  waveformPeaksCache.delete(key);
  waveformPeaksCache.set(key, entry);
  return entry;
}

function setCachedPeaks(key: string, value: { peaks: number[]; duration: number }): void {
  waveformPeaksCache.delete(key);
  waveformPeaksCache.set(key, value);
  while (waveformPeaksCache.size > MAX_PEAKS_CACHE) {
    const oldest = waveformPeaksCache.keys().next().value as string | undefined;
    if (!oldest) break;
    waveformPeaksCache.delete(oldest);
  }
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, select, input, textarea, [role='slider']") || target.isContentEditable);
}

export const AudioWaveformPlayer = memo(function AudioWaveformPlayer({
  itemId,
  title,
  ext,
  sizeBytes = 0,
  src,
  bookmarks,
  isAdmin,
  externalSeek,
  onCreateBookmark,
  onUpdateBookmark,
  onDeleteBookmark,
}: AudioWaveformPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const waveContainerRef = useRef<HTMLDivElement>(null);
  const hoverTooltipRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [loop, setLoop] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [peaks, setPeaks] = useState<number[]>(() => generateFallbackWaveform(itemId, 160));
  const [decoding, setDecoding] = useState(true);
  const [decodeNotice, setDecodeNotice] = useState("");
  const [audioError, setAudioError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [creatingBookmark, setCreatingBookmark] = useState(false);

  // Decode audio peaks via Web Audio API
  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setAudioError("");
    setDecodeNotice("");
    setCreatingBookmark(false);

    const fallback = generateFallbackWaveform(itemId, 160);
    setPeaks(fallback);

    const cacheKey = `${itemId}:${src}`;
    const cached = getCachedPeaks(cacheKey);
    if (cached) {
      setPeaks(cached.peaks);
      if (cached.duration > 0) setDuration((prev) => (prev > 0 ? prev : cached.duration));
      setDecoding(false);
      return;
    }

    if (sizeBytes > MAX_DECODE_BYTES) {
      setDecoding(false);
      setDecodeNotice("文件较大，已使用流式播放与简化波形");
      return;
    }

    const controller = new AbortController();
    let audioCtx: AudioContext | null = null;
    const closeAudioCtx = () => {
      const ctx = audioCtx;
      audioCtx = null;
      if (ctx && ctx.state !== "closed") {
        void ctx.close().catch(() => undefined);
      }
    };
    setDecoding(true);

    void (async () => {
      try {
        const response = await fetch(src, { credentials: "same-origin", signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = Number(response.headers.get("content-length") ?? "0");
        if (contentLength > MAX_DECODE_BYTES) {
          setDecoding(false);
          setDecodeNotice("文件较大，已使用流式播放与简化波形");
          return;
        }
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        if (buffer.byteLength > MAX_DECODE_BYTES) {
          setDecoding(false);
          setDecodeNotice("文件较大，已使用流式播放与简化波形");
          return;
        }
        const AudioContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextCtor) {
          setDecoding(false);
          return;
        }
        audioCtx = new AudioContextCtor();
        const decoded = await audioCtx.decodeAudioData(buffer);
        if (controller.signal.aborted) return;
        const channels: Float32Array[] = [];
        const chCount = Math.min(2, decoded.numberOfChannels);
        for (let ch = 0; ch < chCount; ch += 1) {
          channels.push(decoded.getChannelData(ch));
        }
        const nextPeaks = extractWaveformPeaks(channels, 180);
        setCachedPeaks(cacheKey, { peaks: nextPeaks, duration: decoded.duration > 0 ? decoded.duration : 0 });
        setPeaks(nextPeaks);
        if (decoded.duration > 0) {
          setDuration((prev) => (prev > 0 ? prev : decoded.duration));
        }
        setDecoding(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        setDecoding(false);
        setDecodeNotice(err instanceof Error ? "当前格式不支持波形解码，已使用流式播放" : "");
      } finally {
        closeAudioCtx();
      }
    })();

    return () => {
      controller.abort();
      closeAudioCtx();
    };
  }, [itemId, sizeBytes, src]);

  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const hoverRatioRef = useRef<number | null>(null);
  const peaksRef = useRef(peaks);
  const renderedPeaksRef = useRef<number[]>(peaks);
  const peakAnimRef = useRef(0);
  peaksRef.current = peaks;

  // Stable canvas renderer using refs so ResizeObserver mounts once instead of every frame.
  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    const container = waveContainerRef.current;
    if (!canvas || !container) return;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const activePeaks = renderedPeaksRef.current.length > 0 ? renderedPeaksRef.current : peaksRef.current;
    const activeDuration = durationRef.current;
    const activeTime = currentTimeRef.current;
    const activeHover = hoverRatioRef.current;

    const barCount = activePeaks.length;
    const gap = Math.max(1.5, Math.min(3, width / (barCount * 3.5)));
    const barWidth = Math.max(1.5, (width - gap * (barCount - 1)) / barCount);
    const progress = activeDuration > 0 ? Math.max(0, Math.min(1, activeTime / activeDuration)) : 0;
    const progressX = progress * width;
    const hoverX = activeHover !== null ? activeHover * width : -1;
    const midY = height * 0.54;
    const maxAmpTop = height * 0.44;
    const maxAmpBottom = height * 0.32;
    const radius = Math.min(2, barWidth / 2);

    // Subtle center baseline
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fillRect(0, midY - 0.5, width, 1);

    // Batch bars into 6 grouped fills (played/hovered/base x upper/lower) instead of 360 fills.
    const groups = [
      { topColor: "#6ee7b7", botColor: "rgba(110, 231, 183, 0.42)", indices: [] as number[] },
      { topColor: "rgba(110, 231, 183, 0.48)", botColor: "rgba(110, 231, 183, 0.22)", indices: [] as number[] },
      { topColor: "rgba(255, 255, 255, 0.28)", botColor: "rgba(255, 255, 255, 0.13)", indices: [] as number[] },
    ];
    for (let i = 0; i < barCount; i += 1) {
      const barCenter = i * (barWidth + gap) + barWidth * 0.5;
      const bucket = barCenter <= progressX ? 0 : activeHover !== null && barCenter <= hoverX ? 1 : 2;
      groups[bucket].indices.push(i);
    }
    for (const group of groups) {
      if (group.indices.length === 0) continue;
      ctx.fillStyle = group.topColor;
      ctx.beginPath();
      for (const i of group.indices) {
        const x = i * (barWidth + gap);
        const topH = Math.max(2, activePeaks[i] * maxAmpTop);
        ctx.roundRect(x, midY - topH, barWidth, topH, radius);
      }
      ctx.fill();
      ctx.fillStyle = group.botColor;
      ctx.beginPath();
      for (const i of group.indices) {
        const x = i * (barWidth + gap);
        const bottomH = Math.max(1.5, activePeaks[i] * maxAmpBottom);
        ctx.roundRect(x, midY + 1.5, barWidth, bottomH, radius);
      }
      ctx.fill();
    }

    // Hover cursor line
    if (activeHover !== null) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
      ctx.fillRect(hoverX - 0.5, 0, 1, height);
    }

    // Playhead needle
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(Math.max(0, Math.min(width - 2, progressX - 1)), 0, 2, height);
  }, []);

  // Smooth RAF canvas draw while playing; throttle React timecode updates to ~5 Hz.
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let lastStateAt = 0;
    const tick = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const audio = audioRef.current;
      if (audio) {
        currentTimeRef.current = audio.currentTime;
        drawWaveform();
        if (now - lastStateAt >= 200) {
          lastStateAt = now;
          setCurrentTime(audio.currentTime);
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
  }, [drawWaveform, playing]);

  useEffect(() => {
    const from = renderedPeaksRef.current;
    const to = peaks;
    if (peakAnimRef.current) {
      window.cancelAnimationFrame(peakAnimRef.current);
      peakAnimRef.current = 0;
    }
    if (prefersReducedMotion() || from.length === 0 || from === to) {
      renderedPeaksRef.current = to;
      drawWaveform();
      return;
    }
    const start = performance.now();
    const durationMs = 240;
    const resample = (arr: number[], ratio: number) => {
      const idx = Math.min(arr.length - 1, Math.max(0, Math.round(ratio * (arr.length - 1))));
      return arr[idx] ?? 0;
    };
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      renderedPeaksRef.current = to.map((target, i) => {
        const base = from.length === to.length ? from[i] : resample(from, i / Math.max(1, to.length - 1));
        return base + (target - base) * eased;
      });
      drawWaveform();
      if (t < 1) {
        peakAnimRef.current = window.requestAnimationFrame(tick);
      } else {
        peakAnimRef.current = 0;
        renderedPeaksRef.current = to;
      }
    };
    peakAnimRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (peakAnimRef.current) {
        window.cancelAnimationFrame(peakAnimRef.current);
        peakAnimRef.current = 0;
      }
    };
  }, [drawWaveform, peaks]);

  useEffect(() => {
    drawWaveform();
  }, [currentTime, drawWaveform, duration]);

  useEffect(() => {
    const container = waveContainerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => drawWaveform());
    observer.observe(container);
    return () => observer.disconnect();
  }, [drawWaveform]);

  const seekTo = useCallback((timeSec: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = clampTime(timeSec, duration || audio.duration || 0);
    audio.currentTime = target;
    setCurrentTime(target);
  }, [duration]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play().catch((err) => {
        setAudioError(err instanceof Error ? err.message : "音频播放失败");
      });
    } else {
      audio.pause();
    }
  }, []);

  const skipBy = useCallback((deltaSec: number) => {
    seekTo(currentTime + deltaSec);
  }, [currentTime, seekTo]);

  useEffect(() => {
    if (!externalSeek) return;
    seekTo(externalSeek.timeSec);
  }, [externalSeek, seekTo]);

  // Keyboard shortcuts (bubble phase): Space play/pause, B add bookmark, [ / ] prev/next bookmark
  const onAudioKey = useEffectEvent((event: KeyboardEvent) => {
    if (isEditableElement(event.target) || isInteractiveControl(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "Space") {
      event.preventDefault();
      togglePlay();
    } else if ((event.key === "b" || event.key === "B") && isAdmin) {
      event.preventDefault();
      setCreatingBookmark(true);
    } else if (event.key === "[") {
      const target = findAdjacentBookmark(bookmarks, currentTimeRef.current, "prev");
      if (target) {
        event.preventDefault();
        seekTo(target.timeSec);
      }
    } else if (event.key === "]") {
      const target = findAdjacentBookmark(bookmarks, currentTimeRef.current, "next");
      if (target) {
        event.preventDefault();
        seekTo(target.timeSec);
      }
    }
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => onAudioKey(event);
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const waveRectRef = useRef<DOMRect | null>(null);
  const ratioFromPointer = (clientX: number): number => {
    const rect = waveRectRef.current ?? waveContainerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const sortedBookmarks = useMemo(() => sortTimelineBookmarks(bookmarks), [bookmarks]);

  return (
    <div
      className={`audio-player-stage${playing ? " is-playing" : ""}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <audio
        ref={audioRef}
        src={src}
        loop={loop}
        preload="metadata"
        onLoadedMetadata={(event) => {
          const el = event.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
          el.volume = volume;
          el.muted = muted;
          el.playbackRate = playbackRate;
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => {
          if (!playing) setCurrentTime(event.currentTarget.currentTime);
        }}
        onError={() => setAudioError("音频解码或加载失败，请尝试下载原文件")}
      />

      <div className="audio-player-card">
        <div className="audio-player-header">
          <div className="audio-player-disc" aria-hidden="true">
            <Music size={28} />
          </div>
          <div className="audio-player-meta">
            <h2 className="audio-player-title">{title}</h2>
            <div className="audio-player-sub">
              <span className="audio-format-pill">{ext.toUpperCase()}</span>
              <span>{formatTimecode(currentTime, true)} / {formatTimecode(duration, true)}</span>
              {decoding && (
                <span className="audio-decoding-badge">
                  <LoaderCircle size={12} className="spin" />
                  解析波形中
                </span>
              )}
              {!decoding && decodeNotice && <span className="audio-notice">{decodeNotice}</span>}
            </div>
          </div>
        </div>

        {audioError && <div className="audio-player-error" role="alert">{audioError}</div>}

        <div
          ref={waveContainerRef}
          className="audio-waveform-box"
          role="slider"
          aria-label="音频波形进度条"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onPointerEnter={() => {
            waveRectRef.current = waveContainerRef.current?.getBoundingClientRect() ?? null;
          }}
          onPointerDown={(event) => {
            waveRectRef.current = event.currentTarget.getBoundingClientRect();
            event.currentTarget.setPointerCapture(event.pointerId);
            setDragging(true);
            const ratio = ratioFromPointer(event.clientX);
            if (duration > 0) seekTo(ratio * duration);
          }}
          onPointerMove={(event) => {
            const ratio = ratioFromPointer(event.clientX);
            hoverRatioRef.current = ratio;
            drawWaveform();
            const tip = hoverTooltipRef.current;
            if (tip && durationRef.current > 0) {
              tip.dataset.visible = "true";
              tip.style.left = `${Math.max(4, Math.min(96, ratio * 100))}%`;
              tip.textContent = formatTimecode(ratio * durationRef.current, true);
            }
            if (dragging && duration > 0) {
              seekTo(ratio * duration);
            }
          }}
          onPointerUp={(event) => {
            if (dragging) {
              setDragging(false);
              try {
                event.currentTarget.releasePointerCapture(event.pointerId);
              } catch { /* ignore */ }
            }
          }}
          onPointerCancel={() => {
            setDragging(false);
            waveRectRef.current = null;
            hoverRatioRef.current = null;
            if (hoverTooltipRef.current) hoverTooltipRef.current.dataset.visible = "false";
            drawWaveform();
          }}
          onPointerLeave={() => {
            waveRectRef.current = null;
            if (!dragging) {
              hoverRatioRef.current = null;
              if (hoverTooltipRef.current) hoverTooltipRef.current.dataset.visible = "false";
              drawWaveform();
            }
          }}
        >
          <canvas ref={canvasRef} className="audio-waveform-canvas" />

          <div
            ref={hoverTooltipRef}
            className="audio-hover-tooltip"
            data-visible="false"
          />

          <TimelineMarkers key={itemId} kind="audio" bookmarks={sortedBookmarks} duration={duration} onSeek={bm => seekTo(bm.timeSec)} />
        </div>

        <div className="audio-controls-row">
          <div className="audio-controls-left">
            <button type="button" className="media-ctrl-btn is-primary" onClick={togglePlay} title={playing ? "暂停 (Space)" : "播放 (Space)"} aria-label={playing ? "暂停" : "播放"}>
              {playing ? <Pause size={18} /> : <Play size={18} />}
            </button>
            <button type="button" className="media-ctrl-btn" onClick={() => skipBy(-5)} title="后退 5 秒" aria-label="后退 5 秒">
              <RotateCcw size={15} /><span>-5s</span>
            </button>
            <button type="button" className="media-ctrl-btn" onClick={() => skipBy(5)} title="前进 5 秒" aria-label="前进 5 秒">
              <RotateCw size={15} /><span>+5s</span>
            </button>
            <button
              type="button"
              className={`media-ctrl-btn${loop ? " is-active" : ""}`}
              onClick={() => setLoop((v) => !v)}
              title={loop ? "关闭循环播放" : "开启循环播放"}
              aria-label="循环播放"
              aria-pressed={loop}
            >
              <Repeat size={15} />
            </button>
          </div>

          <div className="audio-controls-right">
            <select
              className="media-rate-select"
              value={playbackRate}
              aria-label="播放倍速"
              onChange={(event) => {
                const next = Number(event.target.value);
                setPlaybackRate(next);
                if (audioRef.current) audioRef.current.playbackRate = next;
              }}
            >
              {PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>{rate}x</option>
              ))}
            </select>

            <div className="media-volume-group">
              <button
                type="button"
                className="media-ctrl-btn"
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  if (audioRef.current) audioRef.current.muted = next;
                }}
                aria-label={muted ? "取消静音" : "静音"}
              >
                {muted || volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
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
                  if (audioRef.current) {
                    audioRef.current.volume = next;
                    audioRef.current.muted = next === 0;
                  }
                }}
              />
              <output className="pref-pill">{muted ? 0 : Math.round(volume*100)}%</output>
            </div>

            {isAdmin && (
              <button
                type="button"
                className={`media-ctrl-btn${creatingBookmark ? " is-active" : ""}`}
                onClick={() => setCreatingBookmark((v) => !v)}
                title="在当前时间添加书签批注 (B)"
                aria-label="添加时间轴书签"
              >
                <BookmarkPlus size={16} />
              </button>
            )}
          </div>
        </div>

        <TimelineBookmarkStrip
          itemId={itemId}
          bookmarks={bookmarks}
          currentTimeSec={currentTime}
          isAdmin={isAdmin}
          creating={creatingBookmark}
          onStartCreate={() => setCreatingBookmark(true)}
          onCancelCreate={() => setCreatingBookmark(false)}
          onCreate={onCreateBookmark}
          onUpdate={onUpdateBookmark}
          onDelete={onDeleteBookmark}
          onSeek={(bm) => seekTo(bm.timeSec)}
        />
      </div>
    </div>
  );
});
