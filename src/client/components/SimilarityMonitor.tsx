import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { fetchSimilarityStatus } from "../api";
import type { MediaAccess } from "../types";

const SimilarityProgress = lazy(() =>
  import("./SimilarityProgress").then((m) => ({ default: m.SimilarityProgress })),
);

interface SimilarityMonitorProps {
  enabled: boolean;
  refreshToken: number;
  mediaAccess: MediaAccess | null;
  onMerged?: (count: number) => void;
  onTrash: (ids: string[]) => void;
  onResume: () => void;
}

type SimilaritySnapshot = Awaited<ReturnType<typeof fetchSimilarityStatus>>;

export const SimilarityMonitor = memo(function SimilarityMonitor({
  enabled,
  refreshToken,
  mediaAccess,
  onMerged,
  onTrash,
  onResume,
}: SimilarityMonitorProps) {
  const [status, setStatus] = useState<SimilaritySnapshot | null>(null);
  const [hiddenRunId, setHiddenRunId] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);
  const mergedRef = useRef(false);
  const lastJsonRef = useRef("");

  useEffect(() => {
    if (refreshToken > 0) {
      setStatus(null);
      lastJsonRef.current = "";
      setRequested(!mergedRef.current);
      mergedRef.current = false;
      setHiddenRunId(null);
    }
  }, [refreshToken]);

  useEffect(() => {
    if (!enabled) {
      lastJsonRef.current = "";
      setStatus(null);
      setHiddenRunId(null);
      return;
    }

    let disposed = false;
    let timer: number | undefined;
    let inFlight = false;
    let isScanning = refreshToken > 0;

    const scheduleNext = () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (disposed || document.hidden || !isScanning) return;
      timer = window.setTimeout(() => void poll(), 1_000);
    };

    const poll = async (): Promise<void> => {
      if (disposed || inFlight || document.hidden) return;
      inFlight = true;
      window.clearTimeout(timer);
      timer = undefined;
      try {
        const next = await fetchSimilarityStatus();
        if (disposed) return;
        isScanning = next.progress.status === "scanning";
        const json = JSON.stringify(next);
        if (json !== lastJsonRef.current) {
          lastJsonRef.current = json;
          setStatus(next);
        }
      } catch {
        // The existing toast channel is reserved for actionable foreground errors.
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
        timer = undefined;
      } else if (isScanning) {
        void poll();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    // Defer the initial status check so first-paint thumbnails keep all HTTP/1.1 slots.
    if (refreshToken > 0) {
      void poll();
    } else {
      timer = window.setTimeout(() => void poll(), 1_000);
    }
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled, refreshToken]);

  const handleDismiss = useCallback(() => {
    setRequested(false);
    setHiddenRunId(status?.progress.runId ?? null);
  }, [status?.progress.runId]);

  if (!status) return null;
  if (status.progress.runId !== null && status.progress.runId === hiddenRunId) return null;

  return (
    <Suspense fallback={null}>
      <SimilarityProgress
        key={status.progress.runId + "/" + status.progress.status}
        autoOpen={requested}
        onMerged={onMerged && (count => { mergedRef.current = true; onMerged(count); })}
        progress={status.progress}
        result={status.result}
        mediaAccess={mediaAccess}
        onTrash={onTrash}
        onResume={onResume}
        onDismiss={handleDismiss}
      />
    </Suspense>
  );
});
