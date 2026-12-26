import { useEffect, useRef, useState } from "react";
import { cancelImportBatch, completeImportBatch, createImportBatch, triggerIndexSync, uploadImportFile } from "../api";
import type { CollectWarning, ImportEntry, ImportRecord, ImportEntryState, ImportTarget } from "./types";

export interface CollectionReceipt {
  linkBatchId?: string;
  ids: string[];
  profileId: string;
  label: string;
  undone: boolean;
  folderId: string | null;
}

/** One destination per batch, shared by file picker, folder picker and drop. */
export function useMediaImport(onImported: (ids: string[], target: ImportTarget) => Promise<void>) {
  const [records, setRecords] = useState<ImportRecord[]>([]);
  const [warnings, setWarnings] = useState<CollectWarning[]>([]);
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState<ImportTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelable, setCancelable] = useState(false);
  const [history, setHistory] = useState<CollectionReceipt[]>([]);
  const [lastIds, setLastIds] = useState<string[]>([]);
  const pending = useRef<{ entries: ImportEntry[]; destination: ImportTarget }[]>([]);
  const running = useRef(false);
  const canceled = useRef(false);
  const batch = useRef<string | null>(null);
  const refresh = useRef(onImported);
  useEffect(() => { refresh.current = onImported; }, [onImported]);

  async function run(initial: ImportRecord[], destination: ImportTarget): Promise<void> {
    setLastIds([]);
    running.current = true;
    canceled.current = false;
    setBusy(true);
    setCancelable(true);
    setMessage("");
    const ids: string[] = [];
    const vault = destination.engine === "vault-v1";
    let current = initial;
    let batchLost = false;
    let unconfirmed = false;
    let flushTimer: number | undefined;
    let lastFlushAt = 0;
    const flushRecords = () => {
      if (flushTimer !== undefined) {
        window.clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      lastFlushAt = performance.now();
      setRecords(current);
    };
    const update = (id: string, state: ImportEntryState, immediate = true): void => {
      current = current.map((record) => record.id === id ? { ...record, state } : record);
      if (immediate) {
        flushRecords();
        return;
      }
      const elapsed = performance.now() - lastFlushAt;
      if (elapsed >= 100) {
        flushRecords();
      } else if (flushTimer === undefined) {
        flushTimer = window.setTimeout(flushRecords, 100 - elapsed);
      }
    };
    try {
      const batchId = vault ? "" : await createImportBatch(destination.profileId, destination.folderId);
      batch.current = batchId || null;
      const uploadOne = async (record: ImportRecord): Promise<void> => {
        if (record.state.kind !== "queued") return;
        if (canceled.current) { update(record.id, { kind: "canceled" }); return; }
        const { file } = record;
        update(record.id, { kind: "uploading", sent: 0, total: file.size });
        const progress = (sent: number, total: number): void => {
          if (sent >= total) update(record.id, { kind: "importing" }, true);
          else update(record.id, { kind: "uploading", sent, total }, false);
        };
        const result = await uploadImportFile(batchId, file, record.relativePath, progress,
          record.sourceUrl, vault ? destination : undefined, destination.collect);
        if (result.outcome === "completed") {
          if (result.itemId) ids.push(result.itemId);
          update(record.id, { kind: "completed" });
        }
        else if (result.outcome === "staged") update(record.id, { kind: "staged" });
        else {
          update(record.id, { kind: "failed", error: result.error, retryable: !result.uncertain });
          setMessage(`${record.relativePath}：${result.error}`);
          if (result.batchExpired) { batchLost = true; canceled.current = true; }
          if (result.uncertain) { unconfirmed = true; canceled.current = true; }
        }
      };
      const queued = initial.filter((record) => record.state.kind === "queued");
      let next = 0;
      const worker = async (): Promise<void> => {
        while (!canceled.current) {
          const index = next++;
          const record = queued[index];
          if (!record) return;
          await uploadOne(record);
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, queued.length) }, () => worker()));
      if (canceled.current) {
        current = current.map((record) => record.state.kind === "queued" || record.state.kind === "staged"
          ? { ...record, state: batchLost || unconfirmed
            ? { kind: "failed", error: unconfirmed ? "批次结果未确认，请检查素材库后重新导入" : "批次已结束，请重试", retryable: !unconfirmed }
            : { kind: "canceled" } }
          : record);
        setRecords(current);
      }
      if (!canceled.current && batch.current && current.some((record) => record.state.kind === "completed" || record.state.kind === "staged")) {
        setCancelable(false);
        if (current.some((record) => record.state.kind === "staged")) setMessage("正在批量写入素材库…");
        const committed = await completeImportBatch(batch.current);
        if (committed.outcome === "failed") {
          const retryable = !committed.uncertain;
          current = current.map((record) => record.state.kind === "staged"
            ? { ...record, state: { kind: "failed", error: committed.error, retryable } }
            : record);
          setRecords(current);
          if (committed.uncertain) batch.current = null;
          throw new Error(committed.error);
        }
        if (committed.outcome === "completed" && committed.itemIds) ids.push(...committed.itemIds);
        current = current.map((record) => record.state.kind === "staged" ? { ...record, state: { kind: "completed" } } : record);
        setRecords(current);
        const failure = current.find((record) => record.state.kind === "failed");
        setMessage(failure?.state.kind === "failed" ? `${failure.relativePath}：${failure.state.error}` : "");
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : "导入失败";
      current = current.map((record) => ["queued", "uploading", "importing"].includes(record.state.kind)
        ? { ...record, state: canceled.current ? { kind: "canceled" } : { kind: "failed", error: text, retryable: true } }
        : record);
      setRecords(current);
      setMessage(text);
    } finally {
      setCancelable(false);
      if (current.some((record) => record.state.kind === "completed")) {
        try { if (!vault) await triggerIndexSync(); await refresh.current(ids, destination); }
        catch { setMessage("原文件已导入，索引刷新未完成。请稍后刷新画廊"); }
      }
      if (batch.current) {
        await cancelImportBatch(batch.current).catch(() => undefined);
        batch.current = null;
      }
      if (destination.collect) {
        const requested = new Set(initial.filter(record => record.state.kind === "queued").map(record => record.id));
        const added = current.filter(item => requested.has(item.id) && item.state.kind === "completed");
        if (ids.length && ids.length === added.length) {
          setLastIds(ids);
          const receipt = { ids, folderId: destination.folderId, profileId: destination.profileId, label: added[0]!.relativePath, undone: false };
          setHistory(previous => [receipt, ...previous].slice(0, 20));
        } else if (added.length) {
          setMessage("已入库，但未收到完整素材 ID，无法直接撤销或编辑");
        }
      }
      running.current = false;
      setBusy(false);
      const next = pending.current.shift();
      if (next) begin(next.entries, [], next.destination);
    }
  }

  function begin(entries: ImportEntry[], collectedWarnings: CollectWarning[], destination: ImportTarget): void {
    if (running.current && destination.collect) {
      pending.current.push({ entries, destination });
      setMessage("已排队 · 等待 " + pending.current.length + " 次收藏");
      return;
    }
    if (running.current) { setMessage("正在导入，请等待本批完成后再添加"); return; }
    if (batch.current) void cancelImportBatch(batch.current).catch(() => undefined);
    batch.current = null;
    setTarget(destination);
    setWarnings(collectedWarnings);
    setMessage("");
    const next: ImportRecord[] = entries.map((entry) => ({ ...entry, state: { kind: "queued" } }));
    setRecords(next);
    if (next.length > 0) void run(next, destination);
    else setMessage("没有可导入的文件");
  }

  function retry(id: string): void {
    if (running.current || !target) return;
    const record = records.find((entry) => entry.id === id);
    if (record?.state.kind !== "failed" || !record.state.retryable) return;
    const next = records.map((entry): ImportRecord => entry.id === id ? { ...entry, state: { kind: "queued" } } : entry);
    setRecords(next);
    void run(next, target);
  }

  function cancel(): void {
    pending.current = [];
    canceled.current = true;
    setMessage("已取消剩余和待提交文件，已入库内容保留");
  }

  function dismiss(): void {
    if (running.current) return;
    if (batch.current) void cancelImportBatch(batch.current).catch(() => undefined);
    batch.current = null;
    setRecords([]); setWarnings([]); setMessage(""); setTarget(null);
  }

  return { history, setHistory, lastIds, records, warnings, message, target, busy, cancelable, begin, retry, cancel, dismiss };
}
