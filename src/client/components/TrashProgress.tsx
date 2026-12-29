import { formatBytes } from "../format";
import { useEffect, useRef, useState } from "react";
import { ChevronUp, Pause, Play, Square, X } from "lucide-react";
import type { TrashJobKind, TrashJobSnapshot } from "../../server/trash-job-manager";

interface TrashProgressProps {
  job: TrashJobSnapshot;
  controlBusy: boolean;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onDismiss: () => void;
}

function kindLabel(kind: TrashJobKind | null): string {
  switch (kind) {
    case "trash":
      return "移入回收站";
    case "restore":
      return "还原素材";
    case "delete-selected":
      return "永久删除所选";
    case "empty-trash":
      return "清空回收站";
    default:
      return "回收站任务";
  }
}

function phaseLabel(job: TrashJobSnapshot): string {
  if (job.status === "paused") return "已暂停";
  if (job.status === "stopped") return "已停止";
  if (job.status === "failed") return "执行失败";
  if (job.status === "completed") return "已完成";
  switch (job.phase) {
    case "scanning":
      return "扫描中";
    case "moving":
      return "移入回收站";
    case "restoring":
      return "还原中";
    case "deleting-records":
      return "清理索引记录";
    case "reclaiming-disk":
      return "回收磁盘空间";
    case "queued":
      return "排队中";
    case "done":
      return "已完成";
    default:
      return "处理中";
  }
}

interface ProgressDisplay {
  indeterminate: boolean;
  value?: number;
  max?: number;
  summary: string;
}

function computeProgressDisplay(job: TrashJobSnapshot): ProgressDisplay {
  const kind = kindLabel(job.kind);
  const phase = phaseLabel(job);
  const queueSuffix = job.queuedCount > 0 ? ` · +${job.queuedCount} 排队中` : "";
  const reclaimedSuffix = job.reclaimedBytes > 0 ? ` · 已释放 ${formatBytes(job.reclaimedBytes, "progress")}` : "";

  if (job.status === "completed") {
    const denom = Math.max(job.total, job.processed, job.succeeded);
    const countText = denom > 0
      ? (job.kind === "empty-trash" || job.kind === "delete-selected")
        ? ` · ${job.succeeded.toLocaleString()}/${denom.toLocaleString()}`
        : ` · ${job.processed.toLocaleString()}/${denom.toLocaleString()}`
      : "";
    return {
      indeterminate: false,
      value: 1,
      max: 1,
      summary: `${kind} · ${phase}${countText}${reclaimedSuffix} (100%)${queueSuffix}`,
    };
  }

  if ((job.kind === "empty-trash" || job.kind === "delete-selected")) {
    if (job.status === "stopped" || job.status === "failed") {
      if (job.gcTotal > 0) {
        const value = Math.min(job.gcProcessed, job.gcTotal);
        const pct = Math.round((value / job.gcTotal) * 100);
        return {
          indeterminate: false,
          value,
          max: job.gcTotal,
          summary: `${kind} · ${phase} · 磁盘回收 ${job.gcProcessed.toLocaleString()}/${job.gcTotal.toLocaleString()} (${pct}%)${reclaimedSuffix}${queueSuffix}`,
        };
      }
      if (job.total > 0) {
        const value = Math.min(job.processed, job.total);
        const pct = Math.round((value / job.total) * 100);
        return {
          indeterminate: false,
          value,
          max: job.total,
          summary: `${kind} · ${phase} · ${job.processed.toLocaleString()}/${job.total.toLocaleString()} (${pct}%)${reclaimedSuffix}${queueSuffix}`,
        };
      }
      return {
        indeterminate: false,
        value: 0,
        max: 1,
        summary: `${kind} · ${phase}${reclaimedSuffix}${queueSuffix}`,
      };
    }

    const pausedTag = job.status === "paused" ? " · 已暂停" : "";

    if (job.phase === "scanning" && job.total === 0) {
      return {
        indeterminate: true,
        summary: `${kind} · ${phase}${reclaimedSuffix}${queueSuffix}`,
      };
    }

    if (job.phase === "reclaiming-disk") {
      if (job.gcTotal > 0) {
        const value = Math.min(job.gcProcessed, job.gcTotal);
        const pct = Math.round((value / job.gcTotal) * 100);
        return {
          indeterminate: false,
          value,
          max: job.gcTotal,
          summary: `${kind} · 第 2/2 阶段：回收磁盘 ${job.gcProcessed.toLocaleString()}/${job.gcTotal.toLocaleString()} (${pct}%)${reclaimedSuffix}${pausedTag}${queueSuffix}`,
        };
      }
      if (job.total > 0 && job.processed < job.total) {
        const value = Math.min(job.processed, job.total);
        const pct = Math.round((value / job.total) * 100);
        return {
          indeterminate: false,
          value,
          max: job.total,
          summary: `${kind} · 清理磁盘文件 ${job.processed.toLocaleString()}/${job.total.toLocaleString()} (${pct}%)${reclaimedSuffix}${pausedTag}${queueSuffix}`,
        };
      }
      return {
        indeterminate: true,
        summary: `${kind} · 第 2/2 阶段：回收磁盘空间${reclaimedSuffix}${pausedTag}${queueSuffix}`,
      };
    }

    const max = Math.max(1, job.total);
    const value = Math.min(job.processed, max);
    const pct = job.total > 0 ? Math.round((value / max) * 100) : 0;
    return {
      indeterminate: false,
      value,
      max,
      summary: `${kind} · 第 1/2 阶段：清理记录 ${job.processed.toLocaleString()}/${job.total.toLocaleString()} (${pct}%)${reclaimedSuffix}${pausedTag}${queueSuffix}`,
    };
  }

  const max = Math.max(1, job.total);
  const value = Math.min(job.processed, max);
  const pct = job.total > 0 ? Math.round((value / max) * 100) : 0;
  return {
    indeterminate: false,
    value,
    max,
    summary: `${kind} · ${phase} · ${job.processed.toLocaleString()}/${job.total.toLocaleString()} (${pct}%)${reclaimedSuffix}${queueSuffix}`,
  };
}

function progressToneClass(job: TrashJobSnapshot): string {
  if (job.status === "failed") return "is-failed";
  if (job.status === "paused") return "is-paused";
  if (job.status === "completed") return "is-completed";
  if (job.status === "stopped") return "is-stopped";
  if ((job.kind === "empty-trash" || job.kind === "delete-selected")) return "is-danger";
  return "";
}

export function TrashProgress({
  job,
  controlBusy,
  onPause,
  onResume,
  onStop,
  onDismiss,
}: TrashProgressProps) {
  const [expanded, setExpanded] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (job.status !== "completed" || expanded) return;
    const timer = window.setTimeout(() => onDismissRef.current(), 7_000);
    return () => window.clearTimeout(timer);
  }, [expanded, job.finishedAt, job.jobId, job.status]);

  if (job.status === "idle") return null;

  const terminal = job.status === "completed" || job.status === "stopped" || job.status === "failed";
  const display = computeProgressDisplay(job);
  const toneClass = progressToneClass(job);
  const activeText = job.error ?? job.message ?? "";
  const showDiskMetrics = job.reclaimedBlobs > 0 || job.gcTotal > 0 || (job.kind === "empty-trash" || job.kind === "delete-selected");

  return (
    <section className={`trash-progress-wrapper${toneClass ? ` ${toneClass}` : ""}`} aria-label="回收站任务进度">
      <div className={`progress-drawer${expanded ? " is-open" : ""}`} inert={!expanded || undefined}>
        <div className="progress-drawer-inner">
          <div className="trash-progress-detail" id="trash-progress-detail">
          <div className="trash-progress-metrics">
            <div className="trash-progress-metric">
              <span>任务类型</span>
              <strong>{kindLabel(job.kind)}</strong>
            </div>
            <div className="trash-progress-metric">
              <span>当前状态 / 阶段</span>
              <strong>{phaseLabel(job)}</strong>
            </div>
            <div className="trash-progress-metric">
              <span>已处理 / 总数</span>
              <strong>{job.processed.toLocaleString()} / {job.total.toLocaleString()}</strong>
            </div>
            <div className="trash-progress-metric">
              <span>成功数</span>
              <strong>{job.succeeded.toLocaleString()}</strong>
            </div>
            <div className="trash-progress-metric">
              <span>跳过数</span>
              <strong>{job.skipped.toLocaleString()}</strong>
            </div>
            {showDiskMetrics && (
              <div className="trash-progress-metric">
                <span>已释放磁盘对象与空间</span>
                <strong>
                  {job.gcTotal > 0
                    ? `${job.gcProcessed.toLocaleString()}/${job.gcTotal.toLocaleString()}（释放 ${job.reclaimedBlobs.toLocaleString()} 项 · ${formatBytes(job.reclaimedBytes, "progress")}）`
                    : `${job.reclaimedBlobs.toLocaleString()} 项 · ${formatBytes(job.reclaimedBytes, "progress")}`}
                </strong>
              </div>
            )}
            {job.gcSkippedProtected > 0 && (
              <div className="trash-progress-metric">
                <span>受快照保护跳过</span>
                <strong>{job.gcSkippedProtected.toLocaleString()} 项</strong>
              </div>
            )}
            {job.gcSkippedBusy > 0 && (
              <div className="trash-progress-metric">
                <span>占用中跳过</span>
                <strong>{job.gcSkippedBusy.toLocaleString()} 项</strong>
              </div>
            )}
            {job.queuedCount > 0 && (
              <div className="trash-progress-metric is-wide">
                <span>后续排队任务（{job.queuedCount}）</span>
                <strong>{job.queuedKinds.map((queuedKind) => kindLabel(queuedKind)).join(" → ")}</strong>
              </div>
            )}
          </div>
          {job.error && (
            <p className="trash-progress-error" role="alert">
              错误详情：{job.error}
            </p>
          )}
          </div>
        </div>
      </div>
      <div className="trash-progress-bar">
        {display.indeterminate ? (
          <progress className={toneClass} aria-label="回收站任务进度" />
        ) : (
          <progress className={toneClass} value={display.value} max={display.max} aria-label="回收站任务进度" />
        )}
        <span role="status">{display.summary}</span>
        <span className="trash-progress-active" title={activeText}>{activeText}</span>
        {job.canPause && (
          <button type="button" disabled={controlBusy} onClick={onPause}>
            <Pause size={13} />暂停
          </button>
        )}
        {job.canResume && (
          <button type="button" className="is-primary" disabled={controlBusy} onClick={onResume}>
            <Play size={13} />继续
          </button>
        )}
        {job.canStop && (
          <button type="button" className="is-danger" disabled={controlBusy} onClick={onStop}>
            <Square size={12} />停止
          </button>
        )}
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          aria-expanded={expanded}
          aria-controls="trash-progress-detail"
        >
          <ChevronUp size={13} className={`progress-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" />详情
        </button>
        {terminal && (
          <button type="button" disabled={controlBusy} onClick={onDismiss} aria-label="关闭回收站任务进度">
            <X size={14} />
          </button>
        )}
      </div>
    </section>
  );
}
