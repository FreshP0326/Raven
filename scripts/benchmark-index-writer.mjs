import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { clearInterval, setInterval } from "node:timers";
import { ViewerDatabase } from "../dist-server/db.js";
import { IndexWriter } from "../dist-server/index-writer.js";

const root = await mkdtemp(join(tmpdir(), "raven-writer-bench-"));
const db = new ViewerDatabase(join(root, "bench.sqlite"));
const writer = new IndexWriter(db.path, db);
await writer.replaceFolders([{ id: "F1", name: "测试文件夹", children: [] }]);
let lastTick = performance.now();
let maxEventLoopLag = 0;
let timerTicks = 0;
let maxListRead = 0;
const timer = setInterval(() => {
  const now = performance.now();
  maxEventLoopLag = Math.max(maxEventLoopLag, now - lastTick - 10);
  lastTick = now;
  timerTicks += 1;
}, 10);

const started = performance.now();
for (let batch = 0; batch < 10; batch += 1) {
  const items = Array.from({ length: 1_000 }, (_, index) => ({
    id: `B${batch.toString().padStart(2, "0")}${index.toString().padStart(4, "0")}`,
    name: `素材 ${batch}-${index}`,
    ext: "jpg",
    width: 1_200,
    height: 1_600,
    tags: ["测试", "图片"],
    folders: ["F1"],
    modificationTime: batch * 1_000 + index,
  }));
  await writer.upsertItems(items, false, false);
  const readStarted = performance.now();
  db.queryItems({ limit: 60, sort: "newest", imagesOnly: true });
  maxListRead = Math.max(maxListRead, performance.now() - readStarted);
}

const searchStarted = performance.now();
await writer.rebuildSearchIndex();
const searchRebuildMs = performance.now() - searchStarted;
const folderScopeStarted = performance.now();
await writer.rebuildFolderScope();
const folderScopeRebuildMs = performance.now() - folderScopeStarted;
const randomKeyStarted = performance.now();
await writer.rebuildRandomKeys();
const randomKeyRebuildMs = performance.now() - randomKeyStarted;
const recursiveQueryStarted = performance.now();
const recursivePage = db.queryItems({ limit: 60, folder: "F1", includeSubfolders: true, sort: "newest", imagesOnly: true });
const recursiveQueryMs = performance.now() - recursiveQueryStarted;
const randomQueryStarted = performance.now();
const randomPage = db.queryItems({ limit: 60, folder: "F1", sort: "random", randomSeed: 123456, imagesOnly: true });
const randomQueryMs = performance.now() - randomQueryStarted;

clearInterval(timer);
process.stdout.write(`${JSON.stringify({
  items: db.countItems(),
  totalMs: Math.round(performance.now() - started),
  maxEventLoopLagMs: Math.round(maxEventLoopLag),
  maxListReadMs: Math.round(maxListRead),
  searchRebuildMs: Math.round(searchRebuildMs),
  folderScopeRebuildMs: Math.round(folderScopeRebuildMs),
  randomKeyRebuildMs: Math.round(randomKeyRebuildMs),
  recursiveQueryMs: Math.round(recursiveQueryMs),
  recursiveItems: recursivePage.items.length,
  randomQueryMs: Math.round(randomQueryMs),
  randomItems: randomPage.items.length,
  timerTicks,
})}\n`);

await writer.close();
db.close();
await rm(root, { recursive: true, force: true });
