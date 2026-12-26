import { Worker } from "node:worker_threads";
import type { ViewerDatabase } from "./db.js";
import type { EagleFolder, EagleItem } from "./types.js";

interface WorkerResponse {
  requestId: number;
  ok: boolean;
  error?: string;
  code?: string;
}

type PendingRequest = {
  resolve: () => void;
  reject: (error: Error) => void;
};

export class IndexWriter {
  private readonly worker: Worker | null;
  private readonly pending = new Map<number, PendingRequest>();
  private requestId = 0;
  private closed = false;
  private workerFailed = false;

  constructor(databasePath: string, private readonly localDb: ViewerDatabase) {
    if (process.env.VITEST) {
      this.worker = null;
      return;
    }
    this.worker = this.createWorker(databasePath);
  }

  private createWorker(databasePath: string): Worker {
    const worker = new Worker(new URL("./index-write-worker.js", import.meta.url), {
      workerData: { databasePath },
    });
    worker.on("message", (response: WorkerResponse) => {
      const request = this.pending.get(response.requestId);
      if (!request) return;
      this.pending.delete(response.requestId);
      if (response.ok) request.resolve();
      else request.reject(Object.assign(new Error(response.error ?? "索引写入失败"), { code: response.code }));
    });
    worker.on("error", (error) => this.handleWorkerError(error));
    worker.on("exit", (code) => {
      if (!this.closed || this.pending.size) this.handleWorkerCrash(code);
    });
    return worker;
  }

  private handleWorkerError(error: Error): void {
    console.error("Index writer worker error:", error);
    this.workerFailed = true;

    // 将所有待处理请求降级到主线程
    const pendingRequests = Array.from(this.pending.entries());
    this.pending.clear();

    for (const [, request] of pendingRequests) {
      // 通知调用者 worker 失败，让它们重试
      request.reject(new Error("Worker failed, please retry"));
    }
  }

  private handleWorkerCrash(code: number): void {
    console.error(`Index writer worker crashed with code ${code}`);
    this.workerFailed = true;
    this.rejectAll(new Error(`索引线程异常退出：${code}`));

    // Keep subsequent writes on localDb for the lifetime of this instance.
  }

  upsertItems(items: EagleItem[], updateSearch = true, updateFolderScope = true): Promise<void> {
    // Worker 失败时降级到主线程
    if (!this.worker || this.workerFailed) {
      this.localDb.upsertItems(items, updateSearch, updateFolderScope);
      return Promise.resolve();
    }
    return this.send({ type: "upsert", items, updateSearch, updateFolderScope });
  }

  updateItemPalettes(items: EagleItem[]): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.updateItemPalettes(items);
      return Promise.resolve();
    }
    return this.send({ type: "palettes", items });
  }

  rebuildLegacyColorIndex(): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.rebuildLegacyColorIndex();
      return Promise.resolve();
    }
    return this.send({ type: "rebuild-legacy-colors" });
  }

  replaceFolders(folders: EagleFolder[]): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.replaceFolders(folders);
      return Promise.resolve();
    }
    return this.send({ type: "folders", folders });
  }

  markDeleted(id: string): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.markDeleted(id);
      return Promise.resolve();
    }
    return this.send({ type: "delete", id });
  }

  markDeletedMany(ids: string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    if (!this.worker || this.workerFailed) {
      this.localDb.markDeletedMany(ids);
      return Promise.resolve();
    }
    return this.send({ type: "delete-many", ids });
  }

  purgeDeletedItems(ids: string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    if (!this.worker || this.workerFailed) {
      this.localDb.purgeDeletedItems(ids);
      return Promise.resolve();
    }
    return this.send({ type: "purge-deleted-items", ids });
  }

  updatePaths(id: string, thumbnailPath: string | null, originalPath: string | null): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.updatePaths(id, thumbnailPath, originalPath);
      return Promise.resolve();
    }
    return this.send({ type: "paths", id, thumbnailPath, originalPath });
  }

  clearMediaPaths(id: string): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.clearMediaPaths(id);
      return Promise.resolve();
    }
    return this.send({ type: "clear-paths", id });
  }

  upsertMediaCache(id: string, kind: "thumbnail" | "preview", relativePath: string, sourceVersion: number): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.upsertMediaCache(id, kind, relativePath, sourceVersion);
      return Promise.resolve();
    }
    return this.send({ type: "media-cache", id, kind, relativePath, sourceVersion });
  }

  setMeta(key: string, value: string): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.setMeta(key, value);
      return Promise.resolve();
    }
    return this.send({ type: "meta", key, value });
  }

  deleteMeta(key: string): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.deleteMeta(key);
      return Promise.resolve();
    }
    return this.send({ type: "delete-meta", key });
  }

  rebuildSearchIndex(): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.rebuildSearchIndex();
      return Promise.resolve();
    }
    return this.send({ type: "rebuild-search" });
  }

  rebuildFolderScope(): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.rebuildFolderScope();
      return Promise.resolve();
    }
    return this.send({ type: "rebuild-folder-scope" });
  }

  rebuildRandomKeys(): Promise<void> {
    if (!this.worker || this.workerFailed) {
      this.localDb.rebuildRandomKeys();
      return Promise.resolve();
    }
    return this.send({ type: "rebuild-random-keys" });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.worker) return;
    try {
      if (!this.workerFailed) await this.send({ type: "close" }, true);
    } finally {
      await this.worker.terminate();
    }
  }

  private send(payload: object, allowClosed = false): Promise<void> {
    if ((!allowClosed && this.closed) || !this.worker || this.workerFailed) {
      return Promise.reject(new Error("索引线程已关闭或失败"));
    }
    const requestId = ++this.requestId;
    return new Promise<void>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.worker?.postMessage({ requestId, ...payload });
    });
  }

  private rejectAll(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}
