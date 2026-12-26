import { useCallback, useEffect, useRef, useState } from "react";
import { createTimelineBookmark, deleteTimelineBookmark, fetchTimelineBookmarks, updateTimelineBookmark } from "./api";
import { sortTimelineBookmarks } from "./timeline-bookmarks";
import type { TimelineBookmark } from "./types";

export function useTimelineBookmarks(itemId: string, supportsTimelineBookmarks: boolean, setNativePreviewMessage: (message: string) => void) {
  const activeItemIdRef = useRef(itemId);
  activeItemIdRef.current = itemId;
  const [timelineBookmarks, setTimelineBookmarks] = useState<TimelineBookmark[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setTimelineBookmarks([]);
    if (!supportsTimelineBookmarks) return;
    void fetchTimelineBookmarks(itemId, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setTimelineBookmarks(sortTimelineBookmarks(list));
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setTimelineBookmarks([]);
          setNativePreviewMessage("时间轴书签加载失败");
        }
      });
    return () => controller.abort();
  }, [itemId, supportsTimelineBookmarks, setNativePreviewMessage]);

  const handleCreateTimelineBookmark = useCallback(async (input: { timeSec: number; frameIndex: number | null; note: string; color: string }) => {
    const targetId = itemId;
    const created = await createTimelineBookmark(targetId, input);
    if (activeItemIdRef.current !== targetId) return;
    setTimelineBookmarks((prev) => sortTimelineBookmarks([...prev, created]));
  }, [itemId]);

  const handleUpdateTimelineBookmark = useCallback(async (bookmarkId: string, patch: Partial<{ note: string; color: string }>) => {
    const targetId = itemId;
    const updated = await updateTimelineBookmark(targetId, bookmarkId, patch);
    if (activeItemIdRef.current !== targetId) return;
    setTimelineBookmarks((prev) => sortTimelineBookmarks(prev.map((entry) => (entry.id === updated.id ? updated : entry))));
  }, [itemId]);

  const handleDeleteTimelineBookmark = useCallback(async (bookmarkId: string) => {
    const targetId = itemId;
    await deleteTimelineBookmark(targetId, bookmarkId);
    if (activeItemIdRef.current !== targetId) return;
    setTimelineBookmarks((prev) => prev.filter((entry) => entry.id !== bookmarkId));
  }, [itemId]);
  return { timelineBookmarks, handleCreateTimelineBookmark, handleUpdateTimelineBookmark, handleDeleteTimelineBookmark };
}
