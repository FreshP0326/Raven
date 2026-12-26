import type { CreatorActivity, SyncBarProgress } from "../server/vault/index";
import type { IndexStatus } from "./types";

export const SYNC_ACTIVITY_EVENT = "raven:sync-activity";

export function notifySyncActivityChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SYNC_ACTIVITY_EVENT));
  }
}

export function shortPostId(id: string): string {
  return "#" + (id.length > 18 ? id.slice(0, 12) + "…" : id);
}

export function formatLastSyncTime(timestamp: number | null | undefined, now = Date.now()): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return "尚无记录";
  const delta = now - timestamp;
  if (delta >= 0 && delta < 60_000) return "刚刚";
  const date = new Date(timestamp);
  const current = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return `今天 ${hhmm}`;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
}

export type IndexSyncActivity = {
  kind: "phase" | "verification" | "reconciliation" | "palette" | "metadata" | "operation";
  tone: "running" | "failed";
  label: string;
  detail: string;
  processed?: number;
  total?: number;
  percent?: number;
  itemsPerSecond?: number;
  indeterminate: boolean;
};

const OPERATION_LABELS: Record<Exclude<IndexStatus["operation"], "idle">, string> = {
  startup: "启动索引",
  sync: "增量同步",
  "folder-sync": "文件夹同步",
  verification: "完整校验",
  reconciliation: "索引对账",
  palette: "调色板索引",
  backup: "数据库备份",
  restore: "数据库恢复",
};

export function deriveIndexSyncActivity(index: IndexStatus | null): IndexSyncActivity | null {
  if (!index) return null;
  if (index.phase === "error" || index.phase === "degraded") {
    return {
      kind: "phase",
      tone: "failed",
      label: "索引异常",
      detail: index.message || "索引状态异常",
      indeterminate: false,
    };
  }
  if (index.phase !== "ready" && index.phase !== "idle") {
    const hasTotal = index.expected > 0;
    const percent = hasTotal ? Math.min(100, Math.round((index.indexed / index.expected) * 100)) : undefined;
    return {
      kind: "phase",
      tone: "running",
      label: "索引同步",
      detail: index.message || "正在构建图库索引",
      processed: index.indexed,
      total: hasTotal ? index.expected : undefined,
      percent,
      itemsPerSecond: index.itemsPerSecond,
      indeterminate: !hasTotal,
    };
  }
  if (index.phase === "ready") {
    if (index.verification.state === "running") {
      const hasTotal = index.verification.total > 0;
      const percent = hasTotal ? Math.min(100, Math.round((index.verification.checked / index.verification.total) * 100)) : undefined;
      return {
        kind: "verification",
        tone: "running",
        label: "图库校验",
        detail: hasTotal
          ? `已校验 ${index.verification.checked.toLocaleString()} / ${index.verification.total.toLocaleString()} 项`
          : "正在校验图库文件",
        processed: index.verification.checked,
        total: hasTotal ? index.verification.total : undefined,
        percent,
        itemsPerSecond: index.verification.itemsPerSecond,
        indeterminate: !hasTotal,
      };
    }
    if (index.reconciliation.state === "running") {
      return {
        kind: "reconciliation",
        tone: "running",
        label: "索引对账",
        detail: `已扫描 ${index.reconciliation.scannedDirectories.toLocaleString()} 个目录`,
        indeterminate: true,
      };
    }
    if (index.palette.state === "building") {
      const hasTotal = index.palette.total > 0;
      const percent = hasTotal ? Math.min(100, Math.round((index.palette.processed / index.palette.total) * 100)) : undefined;
      return {
        kind: "palette",
        tone: "running",
        label: "调色板索引",
        detail: hasTotal
          ? `已处理 ${index.palette.processed.toLocaleString()} / ${index.palette.total.toLocaleString()} 项`
          : "正在提取调色板",
        processed: index.palette.processed,
        total: hasTotal ? index.palette.total : undefined,
        percent,
        itemsPerSecond: index.palette.itemsPerSecond,
        indeterminate: !hasTotal,
      };
    }
    if (index.metadata.state === "building") {
      const hasTotal = index.metadata.total > 0;
      const percent = hasTotal ? Math.min(100, Math.round((index.metadata.processed / index.metadata.total) * 100)) : undefined;
      return {
        kind: "metadata",
        tone: "running",
        label: "元数据索引",
        detail: hasTotal
          ? `已处理 ${index.metadata.processed.toLocaleString()} / ${index.metadata.total.toLocaleString()} 项`
          : "正在更新元数据索引",
        processed: index.metadata.processed,
        total: hasTotal ? index.metadata.total : undefined,
        percent,
        itemsPerSecond: index.metadata.itemsPerSecond,
        indeterminate: !hasTotal,
      };
    }
    if (index.operation !== "idle") {
      const hasTotal = index.total > 0;
      const percent = hasTotal ? Math.min(100, Math.round((index.processed / index.total) * 100)) : undefined;
      return {
        kind: "operation",
        tone: "running",
        label: OPERATION_LABELS[index.operation],
        detail: index.message || (hasTotal
          ? `已处理 ${index.processed.toLocaleString()} / ${index.total.toLocaleString()} 项`
          : `正在执行${OPERATION_LABELS[index.operation]}`),
        processed: hasTotal ? index.processed : undefined,
        total: hasTotal ? index.total : undefined,
        percent,
        itemsPerSecond: index.itemsPerSecond,
        indeterminate: !hasTotal,
      };
    }
  }
  return null;
}

export function describeCreatorSyncPhase(sync: SyncBarProgress): {
  short: string;
  full: string;
  icon: "pause" | "error" | "download" | "save" | "scan";
} {
  if (sync.paused) {
    return { short: "已暂停", full: "同步已暂停，已完成进度已保存", icon: "pause" };
  }
  if (sync.failed) {
    return { short: "失败", full: sync.lastFailure || "同步失败，可在同步记录中查看详情", icon: "error" };
  }
  if (sync.total === undefined) {
    return { short: "扫描中", full: "正在扫描作品列表", icon: "scan" };
  }
  if (sync.phase === "index") {
    return { short: "核对原图", full: "正在核对本地原图", icon: "scan" };
  }
  if (sync.downloading.length > 0) {
    const shown = sync.downloading.slice(0, 2).map(shortPostId).join("、");
    const suffix = sync.downloading.length > 2 ? ` 等 ${sync.downloading.length} 项` : "";
    return { short: "下载中", full: `正在下载 ${shown}${suffix}`, icon: "download" };
  }
  if (sync.phase === "save") {
    return { short: "入库中", full: "正在写入图库", icon: "save" };
  }
  return { short: "核对中", full: "正在核对作品", icon: "scan" };
}

export type StatusBarTone = "running" | "queued" | "paused" | "failed" | "done" | "idle";
export type StatusBarQuickAction = "pause" | "resume" | "retry" | null;

export type StatusBarModel = {
  tone: StatusBarTone;
  label: string;
  subject?: string;
  percent?: number;
  indeterminate: boolean;
  metric: string;
  phaseShort?: string;
  extraCount: number;
  failedBadgeCount: number;
  quickAction: StatusBarQuickAction;
  hasPopover: boolean;
  hasLiveWork: boolean;
  indexActivity: IndexSyncActivity | null;
};

export function deriveStatusBarModel({
  activity,
  index,
  canBrowseCreators,
  justFinished,
}: {
  activity: CreatorActivity | null;
  index: IndexStatus | null;
  canBrowseCreators: boolean;
  justFinished: boolean;
}): StatusBarModel {
  const creatorSync = canBrowseCreators ? activity?.sync : undefined;
  const indexActivity = deriveIndexSyncActivity(index);
  const conversion = canBrowseCreators ? activity?.conversion : undefined;
  const queuedSync = canBrowseCreators ? (activity?.queuedSync ?? 0) : 0;
  const failedTotal = canBrowseCreators ? (activity?.failedTotal ?? 0) : 0;

  const slotCount =
    Number(Boolean(creatorSync) || queuedSync > 0) +
    Number(Boolean(conversion)) +
    Number(Boolean(indexActivity));
  const extraCount = Math.max(0, slotCount - 1);
  const hasLiveWork = Boolean(creatorSync?.running || conversion || indexActivity?.tone === "running");

  if (creatorSync && creatorSync.running) {
    const percent = creatorSync.total
      ? Math.min(100, Math.floor((creatorSync.processed * 100) / creatorSync.total))
      : undefined;
    return {
      tone: "running",
      label: creatorSync.count > 1
        ? `同步第 ${creatorSync.position}/${creatorSync.count} 位画师`
        : "同步中",
      subject: creatorSync.name,
      percent,
      indeterminate: creatorSync.total === undefined,
      metric: creatorSync.total === undefined
        ? `已发现 ${creatorSync.discovered} 张`
        : `${percent}% · ${creatorSync.processed}/${creatorSync.total}`,
      phaseShort: describeCreatorSyncPhase(creatorSync).short,
      extraCount,
      failedBadgeCount: 0,
      quickAction: "pause",
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (indexActivity) {
    return {
      tone: indexActivity.tone,
      label: indexActivity.label,
      percent: indexActivity.percent,
      indeterminate: indexActivity.indeterminate,
      metric: indexActivity.percent !== undefined && indexActivity.total !== undefined
        ? `${indexActivity.percent}% · ${(indexActivity.processed ?? 0).toLocaleString()}/${indexActivity.total.toLocaleString()}`
        : indexActivity.detail,
      extraCount,
      failedBadgeCount: 0,
      quickAction: null,
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (conversion) {
    const percent = conversion.hasTotal && conversion.total > 0
      ? Math.min(100, Math.floor((conversion.done * 100) / conversion.total))
      : undefined;
    return {
      tone: "running",
      label: "图片转换",
      percent,
      indeterminate: !conversion.hasTotal,
      metric: conversion.hasTotal
        ? `${percent}% · ${conversion.done}/${conversion.total}`
        : `剩余 ${conversion.running + conversion.queued} 项`,
      extraCount,
      failedBadgeCount: 0,
      quickAction: null,
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (queuedSync > 0) {
    return {
      tone: "queued",
      label: "同步排队中",
      indeterminate: true,
      metric: `${queuedSync} 位画师`,
      extraCount,
      failedBadgeCount: 0,
      quickAction: null,
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (creatorSync && creatorSync.paused) {
    const percent = creatorSync.total
      ? Math.min(100, Math.floor((creatorSync.processed * 100) / creatorSync.total))
      : undefined;
    return {
      tone: "paused",
      label: creatorSync.count > 1 ? `同步已暂停 ${creatorSync.position}/${creatorSync.count}` : "同步已暂停",
      subject: creatorSync.name,
      percent,
      indeterminate: false,
      metric: creatorSync.total ? `${creatorSync.processed}/${creatorSync.total}` : `已发现 ${creatorSync.discovered} 张`,
      extraCount,
      failedBadgeCount: 0,
      quickAction: "resume",
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (creatorSync && creatorSync.failed) {
    const percent = creatorSync.total
      ? Math.min(100, Math.floor((creatorSync.processed * 100) / creatorSync.total))
      : undefined;
    return {
      tone: "failed",
      label: "同步失败",
      subject: creatorSync.name,
      percent,
      indeterminate: false,
      metric: creatorSync.failedCount ? `失败 ${creatorSync.failedCount} 项` : "点击查看",
      extraCount,
      failedBadgeCount: 0,
      quickAction: "retry",
      hasPopover: true,
      hasLiveWork,
      indexActivity,
    };
  }

  if (justFinished && canBrowseCreators) {
    return {
      tone: "done",
      label: "同步已完成",
      indeterminate: false,
      metric: "",
      extraCount: 0,
      failedBadgeCount: 0,
      quickAction: null,
      hasPopover: false,
      hasLiveWork,
      indexActivity,
    };
  }

  return {
    tone: "idle",
    label: canBrowseCreators ? "同步空闲" : "索引已就绪",
    indeterminate: false,
    metric: !canBrowseCreators && index && index.expected > 0 ? "100%" : "",
    extraCount: 0,
    failedBadgeCount: canBrowseCreators ? failedTotal : 0,
    quickAction: null,
    hasPopover: false,
    hasLiveWork,
    indexActivity,
  };
}
