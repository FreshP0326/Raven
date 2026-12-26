import { parentPort, workerData } from "node:worker_threads";
import { readMtimeIndex } from "./mtime-index.js";

const { path, after } = workerData as { path: string; after: number };
parentPort?.postMessage(await readMtimeIndex(path, after));
