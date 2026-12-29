import { useState } from "react";
import type { CollectionReceipt } from "../import/useMediaImport";
import { ChevronUp, X } from "lucide-react";
import type { CollectWarning, ImportRecord } from "../import/types";

interface ImportProgressProps {
  records: ImportRecord[];
  history: CollectionReceipt[];
  latest?: CollectionReceipt;
  actionBusy: boolean;
  onUndo: (receipt: CollectionReceipt) => void;
  onEdit: (receipt: CollectionReceipt) => void;
  warnings: CollectWarning[];
  message: string;
  target: string;
  busy: boolean;
  onCancel: (() => void) | null;
  onRetry: (id: string) => void;
  onDismiss: () => void;
}

function label(record: ImportRecord): string {
  switch (record.state.kind) {
    case "queued": return "等待";
    case "uploading": return `${Math.round(record.state.sent / Math.max(1, record.state.total) * 100)}%`;
    case "importing": return "入库中";
    case "staged": return "待提交";
    case "completed": return "已入库";
    case "failed": return "失败";
    case "canceled": return "已取消";
  }
}
const warningLabels = { "empty-dir": "空文件夹，已跳过", unreadable: "无法读取，已跳过", unsupported: "格式不支持" };

export function ImportProgress({ history, latest, actionBusy, onUndo, onEdit, records, warnings, message, target, busy, onCancel, onRetry, onDismiss }: ImportProgressProps) {
  const [expanded, setExpanded] = useState(false);
  const completed = records.filter((record) => record.state.kind === "completed").length;
  const staged = records.filter((record) => record.state.kind === "staged").length;
  const failed = records.filter((record) => record.state.kind === "failed").length;
  const canceled = records.filter((record) => record.state.kind === "canceled").length;
  const finished = completed + staged + failed + canceled;
  const current = records.find((record) => record.state.kind === "uploading" || record.state.kind === "importing");
  const actions = (receipt: CollectionReceipt) => <>
    <button type="button" disabled={actionBusy} onClick={() => onUndo(receipt)}>{receipt.undone ? "恢复" : "撤销"}</button>
    {!receipt.undone && <button type="button" onClick={() => onEdit(receipt)}>编辑分类</button>}
  </>;
  const summary = latest?.undone ? "已撤销 " + latest.ids.length + " 项" : busy ? `已上传 ${completed + staged} / ${records.length}` : `已入库 ${completed} 项${failed ? ` · 失败 ${failed}` : ""}${canceled ? ` · 取消 ${canceled}` : ""}`;
  return <section className="import-bar-wrapper" aria-label="媒体导入">
    <div className={`progress-drawer${expanded ? " is-open" : ""}`} inert={!expanded || undefined}>
      <div className="progress-drawer-inner">
        <div className="import-detail" id="import-detail">
      <p className="import-target">导入到 {target} · 原文件入库后，预览按需生成。PSD 可搜索「格式:psd」查看</p>
      {records.map((record) => <div className="import-item" key={record.id}>
        <span className="import-item-name" title={record.relativePath}>{record.relativePath}</span>
        <span>{label(record)}</span>
        {record.state.kind === "failed" && record.state.retryable && <button type="button" disabled={busy} onClick={() => onRetry(record.id)}>重试</button>}
        {record.state.kind === "failed" && <span className="import-item-error">{record.state.error}</span>}
      </div>)}
      {history.length > 0 && <p className="import-target">最近收藏</p>}
      {history.map(receipt => <div className="import-item" key={receipt.ids[0]}>
        <span className="import-item-name">{receipt.label} · {receipt.ids.length} 项{receipt.undone ? " · 已撤销" : ""}</span>
        {actions(receipt)}
      </div>)}
      {warnings.map((warning, index) => <p className="import-warning" key={index}>{warning.path} · {warningLabels[warning.reason]}</p>)}
        </div>
      </div>
    </div>
    <div className="import-bar">
      <progress value={finished} max={Math.max(1, records.length)} aria-label="导入进度" />
      <span role="status">{summary}{warnings.length > 0 ? ` · 跳过 ${warnings.length}` : ""}</span>
      <span className="import-bar-active">{current ? `${current.relativePath} · ${label(current)}` : latest ? target + " · " + latest.label : target}</span>
      {!busy && latest && actions(latest)}
      <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-controls="import-detail">
        <ChevronUp size={13} className={`progress-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" />详情
      </button>
      {busy && onCancel && <button type="button" onClick={onCancel}>取消剩余</button>}
      {!busy && <button type="button" onClick={onDismiss} aria-label="关闭导入进度"><X size={14} /></button>}
    </div>
    {message && <p className="import-message" role="status">{message}</p>}
  </section>;
}
