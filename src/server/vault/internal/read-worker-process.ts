import Database from "better-sqlite3";

// Workers run directly from TypeScript in tests and compiled JavaScript in production.
const suffix = import.meta.url.endsWith(".ts") ? "ts" : "js";
const [
  { findKnownSyncItems },
  { taskActivity },
  { indexedRead, refreshIndex, releaseQueryIndex, folderSql },
  { listCreators, listCreatorsSummary, creatorSortStats, computeCreatorUsage, creatorPreviews, creatorDetail, readCreatorAvatarBlobBytesFromDb, resolveCreatorAvatarFromDb },
  { parseSocialAvatarUrl },
  { resolveMediaAccess },
  { scanAnchor },
  { classifyMediaType },
  { createReadWorkerHandler },
]: [
  typeof import("./creator-sync.js"),
  typeof import("./creator-tasks.js"),
  typeof import("./query-index.js"),
  typeof import("./creators.js"),
  typeof import("../../avatar-sites.js"),
  typeof import("./media-access.js"),
  typeof import("../../similarity-anchor.js"),
  typeof import("../../media-types.js"),
  typeof import("./read-worker-handler.js"),
] = await Promise.all([
  import(`./creator-sync.${suffix}`),
  import(`./creator-tasks.${suffix}`),
  import(`./query-index.${suffix}`),
  import(`./creators.${suffix}`),
  import(`../../avatar-sites.${suffix}`),
  import(`./media-access.${suffix}`),
  import(`../../similarity-anchor.${suffix}`),
  import(`../../media-types.${suffix}`),
  import(`./read-worker-handler.${suffix}`),
]);

const configuredIndex = process.argv[3];
const dbPath = process.argv[2];
if (!dbPath) {
  process.exit(2);
}

// Open with { readonly: true } WITHOUT `PRAGMA query_only = ON` so main DB writes are blocked
// while connection-local permanent TEMP TABLE `_color_hits` works natively!
const db = new Database(dbPath, { readonly: true });
db.pragma("busy_timeout = 5000");
db.pragma("cache_size = -32000");
db.pragma("temp_store = MEMORY");
db.pragma("mmap_size = 268435456");
db.exec("CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY)");

const handleMessage = createReadWorkerHandler(db, configuredIndex, {
  indexedRead,
  refreshIndex,
  releaseQueryIndex,
  folderSql,
  listCreators,
  listCreatorsSummary,
  creatorSortStats,
  computeCreatorUsage,
  creatorPreviews,
  findKnownSyncItems,
  taskActivity,
  creatorDetail,
  readCreatorAvatarBlobBytesFromDb,
  resolveCreatorAvatarFromDb,
  parseSocialAvatarUrl,
  resolveMediaAccess,
  scanAnchor,
  classifyMediaType,
});

process.on("message", (msg: { id: number; op: string; payload?: unknown; skipIndex?: boolean }) => {
  try {
    if (msg.op === "shutdown") {
      releaseQueryIndex();
      db.close();
      process.send?.({ id: msg.id, ok: true, result: { closed: true } });
      process.exit(0);
    }
    const result = handleMessage(msg);
    process.send?.({ id: msg.id, ok: true, result });
  } catch (error) {
    process.send?.({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

process.send?.({
  ready: true,
  protocolVersion: 1,
  role: "vault-read-worker",
  dbPath,
});
