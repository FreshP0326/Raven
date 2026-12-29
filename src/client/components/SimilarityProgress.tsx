import { SimilarityReview } from "./SimilarityReview";
import { useState } from "react";
import { ChevronUp, X } from "lucide-react";
import type { MediaAccess } from "../types";
import { mediaUrl } from "../media";
import type { SimilarityGroup, SimilarityItem, SimilarityProgress as ServerSimilarityProgress, SimilarityScanResult } from "../../server/similarity-cleanup";

interface SimilarityProgressProps {
  progress: ServerSimilarityProgress;
  result: SimilarityScanResult | null;
  mediaAccess: MediaAccess | null;
  autoOpen: boolean;
  onMerged?: (count: number) => void;
  onTrash: (ids: string[]) => void;
  onResume: () => void;
  onDismiss: () => void;
}

function phaseLabel(progress: ServerSimilarityProgress): string {
  if (progress.status === "failed") return `失败${progress.error ? `：${progress.error}` : ""}`;
  if (progress.status === "idle" && progress.resumeAvailable) return "上次任务可继续";
  if (progress.status === "completed") return "检查完成";
  switch (progress.phase) {
    case "folders": return "准备画师文件夹";
    case "hashing": return "计算 pHash";
    case "grouping": return "整理相似组";
    case "automatic-cleanup": return "自动移入回收站";
    default: return "等待开始";
  }
}

function deletableItems(group: SimilarityGroup): SimilarityItem[] {
  return group.items.filter((item) => item.id !== group.representativeId && item.rating <= 0);
}

export function SimilarityProgress({ progress, result, mediaAccess, autoOpen, onMerged, onTrash, onResume, onDismiss }: SimilarityProgressProps) {
  const [expanded, setExpanded] = useState(autoOpen && !!onMerged && result?.mode === "manual");
  const review = onMerged && result?.mode === "manual" && progress.status === "completed" && result.runId === progress.runId;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const candidateGroups = result?.groups ?? [];
  const automaticCount = candidateGroups.reduce((total, group) => total + deletableItems(group).length, 0);
  if (progress.status === "idle" && !progress.resumeAvailable) return null;
  const finished = progress.status === "completed" || progress.status === "failed";
  const toggle = (id: string): void => setSelectedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const submitManualTrash = (): void => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setSelectedIds(new Set());
    onTrash(ids);
  };
  return <section className="similarity-progress-wrapper" aria-label="相似度检查">
    {review && expanded && <SimilarityReview result={result} mediaAccess={mediaAccess}
      onClose={() => setExpanded(false)} onMerged={count => { onDismiss(); onMerged(count); }} />}
    {!review && finished && result && result.runId === progress.runId && <div className={`progress-drawer${expanded ? " is-open" : ""}`} inert={!expanded || undefined}><div className="progress-drawer-inner"><div className="similarity-detail" id="similarity-detail">
      <p className="similarity-detail-summary">阈值 {result.threshold.toFixed(result.threshold % 1 === 0 ? 0 : 2)}% · {result.folders.length} 个画师文件夹 · {result.groups.length} 组候选 · {result.scannedItems} 张图片</p>
      {result.mode === "automatic" ? <p className="similarity-detail-summary">自动模式已保护评分素材与每组代表图，已处理 {automaticCount} 张候选。移入回收站后仍可恢复。</p> : candidateGroups.length === 0 ? <p className="similarity-detail-summary">没有达到阈值的相似图片组。</p> : candidateGroups.map((group) => <div className="similarity-group" key={group.id}>
        <div className="similarity-group-heading"><strong>{group.folderName}</strong><span>{group.items.length} 张 · 保留 1 张</span></div>
        <div className="similarity-group-items">{group.items.map((item) => {
          const representative = item.id === group.representativeId;
          const protectedItem = item.rating > 0;
          return <label className={`similarity-item${representative ? " is-representative" : ""}`} key={item.id}>
            <input type="checkbox" checked={representative || protectedItem ? false : selectedIds.has(item.id)} disabled={representative || protectedItem} onChange={() => toggle(item.id)} />
            <img src={mediaUrl(item.id, item.modificationTime, "thumbnail", mediaAccess)} alt="" loading="lazy" />
            <span className="similarity-item-meta"><strong title={item.name}>{item.name}</strong><small>{item.width} × {item.height} · {item.score.toFixed(1)}%{representative ? " · 代表图" : protectedItem ? " · 已评分，保护" : ""}</small></span>
          </label>;
        })}</div>
      </div>)}
      {result.mode === "manual" && candidateGroups.length > 0 && <div className="similarity-detail-actions"><span>已选择 {selectedIds.size} 张</span><button type="button" className="is-danger" disabled={selectedIds.size === 0} onClick={submitManualTrash}>移入回收站…</button></div>}
    </div></div></div>}
    <div className="similarity-progress-bar">
      <progress value={progress.completed} max={Math.max(1, progress.total)} aria-label="相似度检查进度" />
      <span role="status">{phaseLabel(progress)} · {progress.completed} / {progress.total} 个画师文件夹 · {progress.groups} 组 · {progress.candidateItems} 张候选</span>
      <span className="similarity-progress-active">{progress.currentFolder ?? (finished ? (progress.resumeFolder ? `可继续：${progress.resumeFolder}` : "可展开查看结果") : "")}</span>
      {progress.status !== "scanning" && progress.resumeAvailable && <button type="button" onClick={onResume}>继续上次任务</button>}
      {finished && <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-controls="similarity-detail"><ChevronUp size={13} className={`progress-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" />详情</button>}
      {finished && <button type="button" onClick={onDismiss} aria-label="关闭相似度检查进度"><X size={14} /></button>}
    </div>
  </section>;
}

