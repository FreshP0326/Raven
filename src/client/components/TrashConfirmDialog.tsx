import { useEffect, useRef, useState, type RefObject } from "react";
import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";
import { emptyTrash, moveItemsToTrash, restoreItemsFromTrash, type TrashJobSnapshot } from "../api";

export type ConfirmDialogState =
  | { kind: "trash"; ids: string[]; afterSuccess?:()=>void }
  | { kind: "restore"; ids: string[] }
  | { kind: "delete-selected"; ids: string[] }
  | { kind: "empty-trash" };

const labels = { trash: "移入回收站", restore: "还原素材", "delete-selected": "永久删除所选", "empty-trash": "永久清空" };

interface Props {
  confirmDialog: ConfirmDialogState;
  profileId: string;
  trashCount: number;
  restoreFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onStarted: (job: TrashJobSnapshot, deduplicated: boolean) => void;
}

export function TrashConfirmDialog({ confirmDialog, profileId, trashCount, restoreFocusRef, onCancel, onStarted }: Props) {
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmBusyRef = useRef(false);
  const trashDialogRef = useRef<HTMLElement>(null);
  const cancelTrashButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelTrashButtonRef.current?.focus();
    const handleDialogKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        if (!confirmBusyRef.current) onCancel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = trashDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener("keydown", handleDialogKey);
    return () => {
      window.removeEventListener("keydown", handleDialogKey);
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target && target.isConnected && !(target instanceof HTMLButtonElement && target.disabled)) {
        target.focus();
      } else {
        const fallback =
          document.querySelector<HTMLElement>(".bulk-select-button:not(:disabled)") ??
          document.querySelector<HTMLElement>(".trash-nav-item");
        fallback?.focus();
      }
    };
  }, [onCancel, restoreFocusRef]);

  async function submit() {
    if (confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    setError(null);
    try {
      if (confirmDialog.kind === "empty-trash") {
        const result = await emptyTrash(profileId);
        onStarted(result.job, Boolean(result.deduplicated));
      } else if (confirmDialog.kind === "delete-selected") {
        const result = await emptyTrash(profileId, confirmDialog.ids);
        onStarted(result.job, Boolean(result.deduplicated));
      } else {
        const result = confirmDialog.kind==="trash"
          ? await moveItemsToTrash(confirmDialog.ids,profileId,!!confirmDialog.afterSuccess)
          : await restoreItemsFromTrash(confirmDialog.ids,profileId);
        restoreFocusRef.current = document.querySelector<HTMLElement>(".bulk-select-button") ?? restoreFocusRef.current;
        onStarted(result.job, false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : labels[confirmDialog.kind] + "失败");
    } finally {
      confirmBusyRef.current = false;
      setConfirmBusy(false);
    }
  }

  return (
    <div
      className="app-dialog-backdrop"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (!confirmBusyRef.current && event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <section
        ref={trashDialogRef}
        className="trash-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-busy={confirmBusy}
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-description"
        tabIndex={-1}
      >
        {confirmDialog.kind === "restore" ? (
          <RotateCcw size={22} className="is-accent" aria-hidden="true" />
        ) : (
          <AlertTriangle size={22} aria-hidden="true" />
        )}
        <h2 id="confirm-dialog-title">
          {confirmDialog.kind === "trash"
            ? "移入回收站？"
            : confirmDialog.kind === "restore"
              ? "还原回收站素材？"
              : confirmDialog.kind === "delete-selected"
                ? "永久删除所选素材？"
              : "永久清空回收站？"}
        </h2>
        <p id="confirm-dialog-description">
          {confirmDialog.kind === "trash"
            ? `将移入 ${confirmDialog.ids.length.toLocaleString()} 项素材，之后可在回收站中恢复。任务将在后台运行，不阻塞正常使用，可在底部进度条随时暂停或停止。`
            : confirmDialog.kind === "restore"
              ? `将还原 ${confirmDialog.ids.length.toLocaleString()} 项素材到原素材库位置。任务将在后台运行，不阻塞正常使用，可在底部进度条随时暂停或停止。`
              : confirmDialog.kind === "delete-selected"
                ? `将永久删除所选的 ${confirmDialog.ids.length.toLocaleString()} 项回收站素材及其原文件。此操作无法撤销。`
              : `将永久删除回收站中的全部 ${trashCount.toLocaleString()} 项素材及其原文件，此操作无法撤销。任务将在后台分批执行并回收磁盘空间，不阻塞正常使用，可在底部进度条随时暂停或停止。`}
        </p>
        {error && (
          <p className="trash-confirm-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button
            ref={cancelTrashButtonRef}
            type="button"
            disabled={confirmBusy}
            onClick={() => {
              onCancel();
            }}
          >
            取消
          </button>
          <button
            type="button"
            className={confirmDialog.kind === "restore" ? "is-primary" : "is-danger"}
            disabled={confirmBusy}
            onClick={() => void submit()}
          >
            {confirmDialog.kind === "restore" ? <RotateCcw size={14} /> : <Trash2 size={14} />}
            {confirmBusy ? "正在提交…" : labels[confirmDialog.kind]}
          </button>
        </footer>
      </section>
    </div>
  );
}
