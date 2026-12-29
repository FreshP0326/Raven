import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

// A passive checkpoint can spend seconds on seeks. Never hold up the HTTP event loop.
const db = new Database(workerData.path, { fileMustExist: true, timeout: 0 });
try {
  db.pragma("synchronous = FULL");
  db.pragma("schema_version");
  const [result] = db.pragma("wal_checkpoint(PASSIVE)") as import("./writer-gateway.js").WalCheckpointResult[];
  parentPort!.postMessage(result);
} finally {
  db.close();
}

