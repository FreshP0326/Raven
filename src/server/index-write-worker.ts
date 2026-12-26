import { parentPort, workerData } from "node:worker_threads";
import { ViewerDatabase } from "./db.js";
import type { EagleFolder, EagleItem } from "./types.js";

interface WorkerData {
  databasePath: string;
}

type WriteRequest =
  | { requestId: number; type: "upsert"; items: EagleItem[]; updateSearch: boolean; updateFolderScope: boolean }
  | { requestId: number; type: "palettes"; items: EagleItem[] }
  | { requestId: number; type: "rebuild-legacy-colors" }
  | { requestId: number; type: "folders"; folders: EagleFolder[] }
  | { requestId: number; type: "delete"; id: string }
  | { requestId: number; type: "delete-many"; ids: string[] }
  | { requestId: number; type: "purge-deleted-items"; ids: string[] }
  | { requestId: number; type: "paths"; id: string; thumbnailPath: string | null; originalPath: string | null }
  | { requestId: number; type: "clear-paths"; id: string }
  | { requestId: number; type: "media-cache"; id: string; kind: "thumbnail" | "preview"; relativePath: string; sourceVersion: number }
  | { requestId: number; type: "meta"; key: string; value: string }
  | { requestId: number; type: "delete-meta"; key: string }
  | { requestId: number; type: "rebuild-search" }
  | { requestId: number; type: "rebuild-folder-scope" }
  | { requestId: number; type: "rebuild-random-keys" }
  | { requestId: number; type: "close" };

const port = parentPort;
if (!port) throw new Error("Index writer must run in a worker thread");

const db = new ViewerDatabase((workerData as WorkerData).databasePath);

port.on("message", (message: WriteRequest) => {
  try {
    switch (message.type) {
      case "upsert":
        db.upsertItems(message.items, message.updateSearch, message.updateFolderScope);
        break;
      case "palettes":
        db.updateItemPalettes(message.items);
        break;
      case "rebuild-legacy-colors":
        db.rebuildLegacyColorIndex();
        break;
      case "folders":
        db.replaceFolders(message.folders);
        break;
      case "delete":
        db.markDeleted(message.id);
        break;
      case "delete-many":
        db.markDeletedMany(message.ids);
        break;
      case "purge-deleted-items":
        db.purgeDeletedItems(message.ids);
        break;
      case "paths":
        db.updatePaths(message.id, message.thumbnailPath, message.originalPath);
        break;
      case "clear-paths":
        db.clearMediaPaths(message.id);
        break;
      case "media-cache":
        db.upsertMediaCache(message.id, message.kind, message.relativePath, message.sourceVersion);
        break;
      case "meta":
        db.setMeta(message.key, message.value);
        break;
      case "delete-meta":
        db.deleteMeta(message.key);
        break;
      case "rebuild-search":
        db.rebuildSearchIndex();
        break;
      case "rebuild-folder-scope":
        db.rebuildFolderScope();
        break;
      case "rebuild-random-keys":
        db.rebuildRandomKeys();
        break;
      case "close":
        db.close();
        port.postMessage({ requestId: message.requestId, ok: true });
        return;
    }
    port.postMessage({ requestId: message.requestId, ok: true });
  } catch (error) {
    port.postMessage({
      requestId: message.requestId,
      ok: false,
      error: error instanceof Error ? error.message : "Unknown index write error",
      code: error && typeof error === "object" ? Reflect.get(error, "code") : undefined,
    });
  }
});
