import Database from "better-sqlite3";
import { mkdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";

const folderColumns = `f.id, f.uid, f.name, f.parent_id, f.depth, f.order_index, f.full_path,
                       f.cover_asset_uid, f.direct_count, f.updated_at`;
const folderOrder = "ORDER BY f.depth ASC, f.order_index ASC, f.name COLLATE NOCASE ASC";
// CROSS JOIN keeps each fallback lookup in folder/asset order so LIMIT 1 can
// stop at the first live member instead of scanning all published assets.
const coverSql = `COALESCE(
               (SELECT a.uid FROM assets a
                JOIN asset_folders af ON af.asset_id = a.rowid_pk
                WHERE a.uid = f.cover_asset_uid AND af.folder_id = f.id AND a.is_deleted = 0),
               (SELECT a.uid FROM asset_folders af INDEXED BY idx_af_folder
                CROSS JOIN assets a ON a.rowid_pk = af.asset_id
                WHERE af.folder_id = f.id AND a.is_deleted = 0
                ORDER BY af.asset_id LIMIT 1)
             )`;

export const folderSql = {
  full: `SELECT ${folderColumns}, ${coverSql} AS cover_item_uid FROM folders f ${folderOrder}`,
  structure: `SELECT ${folderColumns}, NULL AS cover_item_uid FROM folders f ${folderOrder}`,
  covers: `WITH RECURSIVE allowed(id) AS (
             SELECT id FROM folders WHERE uid = @root
             UNION ALL SELECT child.id FROM folders child JOIN allowed ON child.parent_id = allowed.id
           )
           SELECT f.uid, ${coverSql} AS cover FROM folders f
           WHERE f.uid IN (SELECT value FROM json_each(@ids))
             AND (@root IS NULL OR f.id IN (SELECT id FROM allowed))`,
};

// A restored snapshot or a folder-only edit can leave content_revision unchanged.
const keys = `(
  'vault_id','incarnation_id','vault_epoch','content_revision','folder_revision',
  'color_revision','fts_version','extended_formats_v1','notes_revision'
)`;

function version(db: Database.Database) {
  return JSON.stringify(db.prepare(`SELECT key,value FROM meta WHERE key IN ${keys} ORDER BY key`).all());
}

let cached: { key: string; db: Database.Database; version: string; timer: NodeJS.Timeout } | undefined;

export function releaseQueryIndex() {
  if (!cached) return;
  clearTimeout(cached.timer);
  cached.db.close();
  cached = undefined;
}

/** The live DB remains authoritative. Cache errors never make the library unavailable. */
export function indexedRead<T>(source: Database.Database, path: string | undefined,
  query: (db: Database.Database, indexed: boolean) => T): T {
  if (path) {
    try {
      const stat = statSync(path);
      const key = `${path}:${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (cached?.key !== key) {
        releaseQueryIndex();
        const db = new Database(path, { readonly: true, fileMustExist: true });
        try {
          db.pragma("cache_size = -32000");
          db.pragma("temp_store = MEMORY");
          // Windows cannot truncate a file with active mapped views.
          db.pragma(process.platform === "win32" ? "mmap_size = 0" : "mmap_size = 268435456");
          const snapshotVersion = db.pragma("user_version", { simple: true }) === 1 ? version(db) : "";
          cached = { key, db, version: snapshotVersion, timer: setTimeout(releaseQueryIndex, 30_000).unref() };
        } catch (error) {
          db.close();
          throw error;
        }
      }
      cached.timer.refresh();
      if (cached.version && cached.version === version(source)) {
        return query(cached.db, true);
      }
    } catch {
      // Missing, corrupt, or being replaced.
    }
    releaseQueryIndex();
  }
  return query(source, false);
}

/** Run in a registered read subprocess. Publish only a complete, consistent snapshot. */
export function refreshIndex(source: Database.Database, path: string) {
  const valid = indexedRead(source, path, (db, indexed) => {
    if (!indexed) return false;
    db.prepare("SELECT * FROM folder_tree LIMIT 1").get();
    return true;
  });
  releaseQueryIndex();
  if (valid) return "current";
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".building";
  rmSync(tmp, { force: true });
  const disk = statfsSync(dirname(path));
  if (disk.bavail * disk.bsize < statSync(source.name).size + 256 * 1024 * 1024) {
    throw new Error("Insufficient space for the Vault query index");
  }
  let complete = false;
  const cache = new Database(tmp);
  try {
    // The temporary output is disposable. Only the local projection is written.
    cache.pragma("journal_mode = OFF");
    cache.pragma("synchronous = OFF");
    cache.pragma("cache_size = -128000");
    cache.pragma("temp_store = MEMORY");
    cache.prepare("ATTACH DATABASE ? AS original").run(source.name);
    cache.transaction(() => {
      cache.exec(`
        CREATE TABLE meta AS SELECT key,value FROM original.meta WHERE key IN ${keys};
        CREATE TABLE assets AS SELECT rowid_pk,uid,blob_id,name,name_norm,ext,media_type,size,
          width,height,has_thumbnail,star,modification_time,btime,mtime,random_key,is_deleted
          FROM original.assets NOT INDEXED;
        CREATE UNIQUE INDEX idx_assets_pk ON assets(rowid_pk);
        CREATE UNIQUE INDEX idx_assets_uid ON assets(uid);
        CREATE INDEX idx_assets_mod ON assets(is_deleted,modification_time DESC,rowid_pk DESC);
        CREATE INDEX idx_assets_random ON assets(is_deleted,random_key,rowid_pk);
        CREATE INDEX idx_assets_name ON assets(is_deleted,name COLLATE NOCASE,rowid_pk);
        CREATE INDEX idx_assets_type ON assets(is_deleted,media_type,modification_time DESC);
        CREATE INDEX idx_assets_ext ON assets(is_deleted,ext,rowid_pk);
        CREATE TABLE blobs AS SELECT id,content_hash,palette_primary_css,gc_state FROM original.blobs NOT INDEXED;
        CREATE UNIQUE INDEX idx_blob_pk ON blobs(id);
        CREATE TABLE folders AS SELECT * FROM original.folders;
        CREATE UNIQUE INDEX idx_folder_pk ON folders(id);
        CREATE UNIQUE INDEX idx_folder_uid ON folders(uid);
        CREATE INDEX idx_parent ON folders(parent_id);
        CREATE TABLE asset_folders AS SELECT * FROM original.asset_folders NOT INDEXED;
        CREATE UNIQUE INDEX idx_af_asset ON asset_folders(asset_id,folder_id);
        CREATE INDEX idx_af_folder ON asset_folders(folder_id,asset_id);
        CREATE TABLE folder_tree AS ${folderSql.full};
        CREATE TABLE tags AS SELECT id,name,name_norm FROM original.tags;
        CREATE UNIQUE INDEX idx_tags_norm ON tags(name_norm);
        CREATE TABLE asset_tags AS SELECT * FROM original.asset_tags NOT INDEXED;
        CREATE INDEX idx_at_tag ON asset_tags(tag_id,asset_id);
        CREATE TABLE tag_counts AS SELECT t.id,t.name,coalesce(c.n,0) AS count FROM tags t LEFT JOIN (
          SELECT tag_id,count(*) AS n FROM asset_tags INDEXED BY idx_at_tag
          WHERE asset_id NOT IN (SELECT rowid_pk FROM assets WHERE is_deleted=1) GROUP BY tag_id
        ) c ON t.id=c.tag_id;
        CREATE TABLE totals AS SELECT
          (SELECT count(*) FROM assets WHERE is_deleted=0) AS total,
          (SELECT count(*) FROM assets WHERE is_deleted=1) AS trash,
          (SELECT count(*) FROM blobs WHERE gc_state='live') AS blobs;
        CREATE TABLE asset_annotations AS SELECT asset_rowid,annotation_norm FROM original.asset_annotations;
        CREATE TABLE note_bodies AS SELECT * FROM original.note_bodies;
        CREATE VIRTUAL TABLE assets_fts USING fts5(name_norm,annotation_norm,content='',tokenize='trigram');
        INSERT INTO assets_fts(rowid,name_norm,annotation_norm)
          SELECT rowid,name_norm,annotation_norm FROM original.assets_fts;
        PRAGMA main.user_version=1;
      `);
    })();
    if (version(cache) !== version(source)) return "stale";
    cache.close();
    complete = true; // Parent publishes after all readers release the old file.
    return "built";
  } finally {
    if (cache.open) cache.close();
    if (!complete) rmSync(tmp, { force: true });
  }
}
