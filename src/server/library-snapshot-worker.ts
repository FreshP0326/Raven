import Database from "better-sqlite3";
import { parentPort, workerData } from "node:worker_threads";
import { readFolderTree } from "./folder-tree.js";

const { databasePath } = workerData as { databasePath: string };
const db = new Database(databasePath, { readonly: true, fileMustExist: true });
try {
  const snapshot = db.transaction(() => {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'folder_revision'").get() as { value: string } | undefined;
    return { revision: `folders-v3:${row?.value ?? "0"}`, folders: readFolderTree(db) };
  })();
  parentPort?.postMessage(snapshot);
} finally {
  db.close();
}
