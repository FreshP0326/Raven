import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { moveItemsToTrash, restoreItemsFromTrash, type TrashJobSnapshot } from "./api";
import { keepSlot, type Slot } from "./compare";
import type { GalleryItem } from "./types";

interface Decision {
  profileId: string;
  removed: GalleryItem;
  before: GalleryItem[];
  after: GalleryItem[];
}

interface Pending {
  decision: Decision;
  kind: "trash" | "restore";
  jobId: string;
}

// The receipt lives above the dialog so Escape cannot discard an in-flight decision.
export function useCompareDecision(
  profileId: string | undefined,
  items: GalleryItem[] | null,
  setItems: Dispatch<SetStateAction<GalleryItem[] | null>>,
  job: TrashJobSnapshot | null,
  publish: (job: TrashJobSnapshot, fromUserAction: boolean) => void,
  onRemoved: (id: string) => void,
  onError: (message: string) => void,
) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [receipt, setReceipt] = useState<Decision | null>(null);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);
  const activeProfile = useRef(profileId);
  activeProfile.current = profileId;
  const busy = sending || !!pending || job?.status === "running" || job?.status === "paused";

  useEffect(() => {
    setReceipt(null);
    setPending(null);
  }, [profileId]);

  useEffect(() => {
    if (!receipt || busy) return;
    const timer = window.setTimeout(() => setReceipt(null), 10000);
    return () => window.clearTimeout(timer);
  }, [receipt, busy]);

  useEffect(() => {
    if (!pending || !job || pending.decision.profileId !== profileId) return;
    const { decision, kind, jobId } = pending;
    if (job.jobId === jobId && (job.status === "running" || job.status === "paused")) return;
    setPending(null);
    if (job.jobId !== jobId || job.profileId !== profileId || job.kind !== kind ||
        job.status !== "completed" || job.succeeded !== 1 || job.total !== 1) {
      onError(job.error || "未确认操作成功，请检查回收站。对比队列未变更");
      return;
    }
    if (kind === "trash") {
      onRemoved(decision.removed.id);
      setItems(current => current === decision.before ? decision.after : current);
      setReceipt(decision);
    } else {
      // A later comparison or a manually edited queue belongs to the user.
      setItems(current => current === decision.after ? decision.before : current);
      setReceipt(null);
    }
  }, [pending, job, profileId, setItems, onRemoved, onError]);

  async function submit(decision: Decision, kind: Pending["kind"]) {
    if (busy || lock.current || !profileId || decision.profileId !== profileId) return;
    lock.current = true;
    setSending(true);
    try {
      const change = kind === "trash" ? moveItemsToTrash : restoreItemsFromTrash;
      const result = await change([decision.removed.id], profileId, true);
      if (activeProfile.current !== profileId) return;
      if (!result.accepted || !result.job.jobId || result.job.kind !== kind || result.job.profileId !== profileId) {
        throw new Error("无法确认回收站任务，请刷新后检查");
      }
      setPending({ decision, kind, jobId: result.job.jobId });
      publish(result.job, true);
    } catch (error) {
      onError(error instanceof Error ? error.message : "回收站操作失败");
    } finally {
      lock.current = false;
      setSending(false);
    }
  }

  function keep(slot: Slot) {
    if (!items || !profileId || items.length < 2 || items[0].id === items[1].id) return;
    void submit({ profileId, removed: items[1 - slot], before: items, after: keepSlot(items, slot) }, "trash");
  }

  return {
    busy, keep, receipt,
    undo: () => receipt && void submit(receipt, "restore"),
    dismiss: () => setReceipt(null),
  };
}
