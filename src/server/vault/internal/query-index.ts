import Database from "better-sqlite3";
import { mkdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
export const QUERY_INDEX_VERSION = 2;

export const SHAPE_CONDITIONS = {
  landscape: "a.width > a.height * 1.05",
  portrait: "a.width < a.height * 0.95",
  square: "a.width BETWEEN a.height * 0.95 AND a.height * 1.05",
  "panoramic-landscape": "a.width >= 2 * a.height",
  "panoramic-portrait": "a.height >= 2 * a.width",
  "4:3": "abs(1.0*a.width/a.height-4.0/3)<=0.04",
  "3:4": "abs(1.0*a.width/a.height-3.0/4)<=0.04",
  "16:9": "abs(1.0*a.width/a.height-16.0/9)<=0.04",
  "9:16": "abs(1.0*a.width/a.height-9.0/16)<=0.04",
} as const;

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

function removeTmpFiles(tmp: string) {
  rmSync(tmp, { force: true });
  rmSync(`${tmp}-journal`, { force: true });
  rmSync(`${tmp}-wal`, { force: true });
  rmSync(`${tmp}-shm`, { force: true });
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
          const snapshotVersion = db.pragma("user_version", { simple: true }) === QUERY_INDEX_VERSION ? version(db) : "";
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
    db.prepare("SELECT * FROM shape_counts LIMIT 1").get();
    db.prepare("SELECT * FROM tag_usage LIMIT 1").get();
    return true;
  });
  releaseQueryIndex();
  if (valid) return "current";
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".building";
  removeTmpFiles(tmp);
  const disk = statfsSync(dirname(path));
  if (disk.bavail * disk.bsize < statSync(source.name).size + 256 * 1024 * 1024) {
    throw new Error("Insufficient space for the Vault query index");
  }
  const hasPublishedAt = Boolean(
    source.prepare("SELECT 1 FROM pragma_table_info('assets') WHERE name = 'published_at'").get(),
  );
  const publishedExpr = hasPublishedAt ? "published_at" : "NULL";
  const shapeFields = Object.entries(SHAPE_CONDITIONS)
    .map(([key, sql]) => `count(*) FILTER (WHERE a.width > 0 AND a.height > 0 AND ${sql}) AS "${key}"`)
    .join(",\n          ");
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
        CREATE TABLE meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        ) WITHOUT ROWID;
        INSERT INTO meta(key, value)
          SELECT key, value FROM original.meta WHERE key IN ${keys};

        CREATE TABLE assets (
          rowid_pk INTEGER PRIMARY KEY,
          uid TEXT NOT NULL,
          blob_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          name_norm TEXT NOT NULL,
          ext TEXT NOT NULL,
          media_type TEXT NOT NULL,
          size INTEGER NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          has_thumbnail INTEGER NOT NULL,
          published_at INTEGER,
          star INTEGER NOT NULL,
          modification_time INTEGER NOT NULL,
          btime INTEGER NOT NULL,
          mtime INTEGER NOT NULL,
          random_key INTEGER NOT NULL,
          is_deleted INTEGER NOT NULL
        );
        INSERT INTO assets(
          rowid_pk, uid, blob_id, name, name_norm, ext, media_type, size,
          width, height, has_thumbnail, published_at, star, modification_time,
          btime, mtime, random_key, is_deleted
        )
        SELECT rowid_pk, uid, blob_id, name, name_norm, ext, media_type, size,
          width, height, has_thumbnail, ${publishedExpr}, star, modification_time,
          btime, mtime, random_key, is_deleted
        FROM original.assets NOT INDEXED;
        CREATE UNIQUE INDEX idx_assets_uid ON assets(uid);
        CREATE INDEX idx_assets_mod ON assets(is_deleted, modification_time DESC, rowid_pk DESC);
        CREATE INDEX idx_assets_random ON assets(is_deleted, random_key, rowid_pk);
        CREATE INDEX idx_assets_name ON assets(is_deleted, name COLLATE NOCASE, rowid_pk);
        CREATE INDEX idx_assets_live_name ON assets(is_deleted, name_norm, rowid_pk);
        CREATE INDEX idx_assets_blob ON assets(blob_id);
        CREATE INDEX idx_assets_media_type ON assets(is_deleted, media_type, modification_time DESC);
        CREATE INDEX idx_assets_media_type_mod ON assets(is_deleted, media_type, modification_time DESC, rowid_pk DESC);
        CREATE INDEX idx_assets_ext ON assets(is_deleted, ext, rowid_pk);
        CREATE INDEX idx_assets_ext_mod ON assets(is_deleted, ext, modification_time DESC, rowid_pk DESC);
        CREATE INDEX idx_assets_star ON assets(is_deleted, star, modification_time DESC);
        CREATE INDEX idx_assets_star_pk ON assets(is_deleted, star DESC, rowid_pk DESC);
        CREATE INDEX idx_assets_size ON assets(is_deleted, size);
        CREATE INDEX idx_assets_btime ON assets(is_deleted, btime);
        CREATE INDEX idx_assets_dims ON assets(is_deleted, width, height);
        CREATE INDEX idx_assets_published ON assets(is_deleted, published_at, rowid_pk);

        CREATE TABLE blobs (
          id INTEGER PRIMARY KEY,
          content_hash TEXT NOT NULL,
          palette_primary_css TEXT,
          gc_state TEXT NOT NULL
        );
        INSERT INTO blobs(id, content_hash, palette_primary_css, gc_state)
          SELECT id, content_hash, palette_primary_css, gc_state FROM original.blobs NOT INDEXED;

        CREATE TABLE folders (
          id INTEGER PRIMARY KEY,
          uid TEXT NOT NULL,
          name TEXT NOT NULL,
          parent_id INTEGER,
          depth INTEGER NOT NULL,
          order_index INTEGER NOT NULL,
          full_path TEXT NOT NULL,
          cover_asset_uid TEXT,
          direct_count INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO folders(id, uid, name, parent_id, depth, order_index, full_path, cover_asset_uid, direct_count, updated_at)
          SELECT id, uid, name, parent_id, depth, order_index, full_path, cover_asset_uid, direct_count, updated_at
          FROM original.folders;
        CREATE UNIQUE INDEX idx_folder_uid ON folders(uid);
        CREATE INDEX idx_parent ON folders(parent_id);
        CREATE TABLE asset_folders (
          asset_id INTEGER NOT NULL,
          folder_id INTEGER NOT NULL,
          PRIMARY KEY(asset_id, folder_id)
        ) WITHOUT ROWID;
        INSERT INTO asset_folders(asset_id, folder_id)
          SELECT asset_id, folder_id FROM original.asset_folders NOT INDEXED;
        CREATE INDEX idx_af_folder ON asset_folders(folder_id, asset_id);

        CREATE TABLE folder_tree AS ${folderSql.full};

        CREATE TABLE tags (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          name_norm TEXT NOT NULL
        );
        INSERT INTO tags(id, name, name_norm)
          SELECT id, name, name_norm FROM original.tags;
        CREATE UNIQUE INDEX idx_tags_norm ON tags(name_norm);

        CREATE TABLE asset_tags (
          asset_id INTEGER NOT NULL,
          tag_id INTEGER NOT NULL,
          PRIMARY KEY(asset_id, tag_id)
        ) WITHOUT ROWID;
        INSERT INTO asset_tags(asset_id, tag_id)
          SELECT asset_id, tag_id FROM original.asset_tags NOT INDEXED;
        CREATE INDEX idx_at_tag ON asset_tags(tag_id, asset_id);

        CREATE TABLE tag_counts AS SELECT t.id, t.name, coalesce(c.n, 0) AS count FROM tags t LEFT JOIN (
          SELECT tag_id, count(*) AS n FROM asset_tags INDEXED BY idx_at_tag
          WHERE asset_id NOT IN (SELECT rowid_pk FROM assets WHERE is_deleted = 1) GROUP BY tag_id
        ) c ON t.id = c.tag_id;

        CREATE TABLE tag_usage (
          tag_id INTEGER PRIMARY KEY,
          n INTEGER NOT NULL
        );
        INSERT INTO tag_usage(tag_id, n)
          SELECT id, count FROM tag_counts;
        CREATE INDEX idx_tag_usage_n ON tag_usage(n DESC, tag_id);

        CREATE TABLE totals AS SELECT
          (SELECT count(*) FROM assets WHERE is_deleted = 0) AS total,
          (SELECT count(*) FROM assets WHERE is_deleted = 1) AS trash,
          (SELECT count(*) FROM blobs WHERE gc_state = 'live') AS blobs;

        CREATE TABLE shape_counts AS
        WITH d(is_deleted) AS (VALUES (0), (1))
        SELECT d.is_deleted,
          ${shapeFields}
        FROM d
        LEFT JOIN assets a INDEXED BY idx_assets_dims
          ON a.is_deleted = d.is_deleted AND a.width > 0 AND a.height > 0
        GROUP BY d.is_deleted;

        CREATE TABLE asset_annotations (
          asset_rowid INTEGER PRIMARY KEY,
          annotation_norm TEXT NOT NULL
        );
        INSERT INTO asset_annotations(asset_rowid, annotation_norm)
          SELECT asset_rowid, annotation_norm FROM original.asset_annotations;

        CREATE TABLE note_bodies (
          asset_rowid INTEGER PRIMARY KEY,
          body TEXT NOT NULL
        );
        INSERT INTO note_bodies(asset_rowid, body)
          SELECT asset_rowid, body FROM original.note_bodies;

        CREATE VIRTUAL TABLE assets_fts USING fts5(name_norm, annotation_norm, content='', tokenize='trigram');
        INSERT INTO assets_fts(rowid, name_norm, annotation_norm)
          SELECT rowid, name_norm, annotation_norm FROM original.assets_fts;

        ANALYZE main;
        PRAGMA main.user_version = ${QUERY_INDEX_VERSION};
      `);
    })();
    if (version(cache) !== version(source)) return "stale";
    cache.close();
    complete = true; // Parent publishes after all readers release the old file.
    return "built";
  } finally {
    if (cache.open) cache.close();
    if (!complete) removeTmpFiles(tmp);
  }
}
