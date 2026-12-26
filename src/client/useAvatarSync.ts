import { useEffect, useEffectEvent, useState } from "react";
import type { AvatarQueueStatus } from "../server/creator-avatars";
import { api } from "./api";

type Notice = { kind: "success" | "error"; message: string };

export function useAvatarSync(
  profileId: string,
  onAvatars: (changes: AvatarQueueStatus["changes"], finished: boolean) => void,
  onNotice: (notice: Notice) => void,
) {
  const [requested, setRequested] = useState(false);
  const [progress, setProgress] = useState<AvatarQueueStatus>();
  const receive = useEffectEvent(onAvatars);
  const notice = useEffectEvent(onNotice);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let watching = requested;
    let cursor = 0;
    let retries = 0;
    const post = <T,>(action: string, params: Record<string, unknown>) =>
      api<T>("/api/admin/creators", {
        method: "POST", headers: { "x-raven-admin": "1" }, signal,
        body: JSON.stringify({ profileId, action, ...params }),
      });

    async function poll(start: boolean) {
      try {
        const next = start
          ? (await post<{ status: AvatarQueueStatus }>("backfillAvatars", { force: true, sidebar: true })).status
          : await post<AvatarQueueStatus>("avatarStatus", { cursor });
        if (signal.aborted) return;
        retries = 0;
        if (!watching && !next.running) return;
        watching = true;
        setProgress(next);
        if (next.changes.length || !next.running) receive(next.changes, !next.running);
        if (!start) cursor = next.cursor;
        if (next.running) {
          timer = window.setTimeout(() => void poll(false), 500);
          return;
        }
        setRequested(false);
        const summary = next.cancelled ? "头像同步已停止"
          : !next.total ? "没有绑定头像来源的创作者"
          : next.updated ? `已更新 ${next.updated} 位创作者头像`
          : next.failed || next.missing ? "头像同步完成" : "所有头像均为最新";
        const missing = next.missing ? `，${next.missing} 位未找到头像` : "";
        const failures = next.failed ? `，${next.failed} 位失败` : "";
        notice({ kind: next.failed ? "error" : "success", message: summary + missing + failures });
      } catch (error) {
        if (signal.aborted) return;
        if (!start && watching && retries++ < 3) {
          timer = window.setTimeout(() => void poll(false), 1200);
          return;
        }
        if (watching) {
          setProgress(undefined);
          setRequested(false);
          notice({ kind: "error", message: error instanceof Error ? error.message : "无法获取头像同步状态" });
        }
      }
    }
    void poll(requested);
    return () => { controller.abort(); window.clearTimeout(timer); };
    // This project's hooks plugin predates React 19.2 effect events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, requested]);

  const syncing = requested || Boolean(progress?.running);
  return { syncing, progress, start: () => {
    if (syncing) return;
    setProgress(undefined);
    setRequested(true);
  } };
}
