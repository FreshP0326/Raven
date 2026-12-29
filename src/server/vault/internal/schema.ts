import { randomUUID } from "node:crypto";
import { migrateCreatorBindings } from "./migrate-creator-bindings.js";
import { parseCreatorHomepageUrl } from "../../subscription.js";
import { CREATOR_DDL } from "./creators.js";
import type Database from "better-sqlite3";
import { classifyMediaType } from "../../media-types.js";
import { PHASH_ALGO_VERSION } from "../../types.js";

export const VAULT_DB_USER_VERSION = 1;
export const VAULT_SCHEMA_VERSION = 1;
export const VAULT_MIN_READER_VERSION = 1;
export const VAULT_FTS_VERSION = 1;
export const VAULT_PALETTE_ALGO_VERSION = 1;
export const VAULT_PHASH_ALGO_VERSION = PHASH_ALGO_VERSION;
export const VAULT_SEARCH_NORM_VERSION = "nfkc-lower-v1";

export { SHAPE_CONDITIONS } from "./query-index.js";

export function normalizeSearchText(input: string): string {
  return input.normalize("NFKC").toLowerCase();
}

export function countCodePoints(input: string): number {
  return Array.from(input).length;
}

export function truncateCodePoints(input: string, maxCodePoints: number): string {
  const cps = Array.from(input);
  return cps.length <= maxCodePoints ? input : cps.slice(0, maxCodePoints).join("");
}

/**
 * Safe LIKE pattern escaping for ESCAPE '\' clauses (escapes \, %, _).
 */
export function escapeLike(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Exact FTS5 trigram literal phrase escaping (always bound via ? SQL parameter).
 */
export function buildFts5TrigramPhrase(normalizedTerm: string): string {
  return `"${normalizedTerm.replace(/"/g, '""')}"`;
}

export function bumpMetaRevision(db: Database.Database, key: string): number {
  const row = db
    .prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
       RETURNING value`,
    )
    .get(key) as { value: string };
  return Number(row.value);
}

export const LIBRARY_DDL_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS blobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_hash TEXT NOT NULL UNIQUE
    CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size >= 0),
  detected_mime TEXT NOT NULL DEFAULT '',
  canonical_ext TEXT NOT NULL DEFAULT '',
  width INTEGER NOT NULL DEFAULT 0 CHECK(width >= 0),
  height INTEGER NOT NULL DEFAULT 0 CHECK(height >= 0),
  aspect_ratio REAL NOT NULL DEFAULT 1.0 CHECK(aspect_ratio > 0),
  shape_bucket INTEGER NOT NULL DEFAULT 0 CHECK(shape_bucket >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(duration_ms >= 0),
  palette_version INTEGER NOT NULL DEFAULT 0 CHECK(palette_version >= 0),
  color_updated_rev INTEGER NOT NULL DEFAULT 0 CHECK(color_updated_rev >= 0),
  palettes_json TEXT NOT NULL DEFAULT '[]',
  palette_primary_css TEXT,
  palette_presence INTEGER NOT NULL DEFAULT 0 CHECK(palette_presence >= 0),
  palette0_rgb INTEGER, palette0_ratio REAL, palette0_l REAL, palette0_a REAL, palette0_b REAL,
  palette1_rgb INTEGER, palette1_ratio REAL, palette1_l REAL, palette1_a REAL, palette1_b REAL,
  phash_version INTEGER NOT NULL DEFAULT 0 CHECK(phash_version >= 0),
  phash_hi INTEGER, phash_lo INTEGER,
  thumb_version INTEGER NOT NULL DEFAULT 0 CHECK(thumb_version >= 0),
  verified_at INTEGER NOT NULL DEFAULT 0 CHECK(verified_at >= 0),
  file_stat_sig TEXT NOT NULL DEFAULT '',
  ref_count INTEGER NOT NULL DEFAULT 1 CHECK(ref_count >= 0),
  created_seq INTEGER NOT NULL CHECK(created_seq >= 0),
  unreferenced_seq INTEGER,
  gc_state TEXT NOT NULL DEFAULT 'live' CHECK(gc_state IN ('live', 'pending_gc', 'deleting')),
  gc_generation INTEGER NOT NULL DEFAULT 0 CHECK(gc_generation >= 0),
  gc_marked_at INTEGER,
  gc_retry_count INTEGER NOT NULL DEFAULT 0 CHECK(gc_retry_count >= 0),
  gc_next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK(gc_next_retry_at >= 0),
  gc_last_error TEXT,
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  CHECK(gc_state <> 'deleting' OR gc_generation > 0),
  CHECK(
    (gc_state = 'live' AND ref_count > 0 AND unreferenced_seq IS NULL AND gc_marked_at IS NULL)
    OR
    (gc_state IN ('pending_gc', 'deleting') AND ref_count = 0
      AND unreferenced_seq IS NOT NULL AND unreferenced_seq >= created_seq
      AND gc_marked_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_blobs_phash_ver ON blobs(phash_version,id);
CREATE INDEX IF NOT EXISTS idx_blobs_gc ON blobs(gc_state, gc_next_retry_at, id)
  WHERE gc_state IN ('pending_gc', 'deleting');
CREATE INDEX IF NOT EXISTS idx_blobs_color_rev ON blobs(color_updated_rev, id)
  WHERE gc_state = 'live';

CREATE TABLE IF NOT EXISTS blob_color_tombstones (
  rev INTEGER NOT NULL,
  blob_id INTEGER NOT NULL,
  PRIMARY KEY(rev, blob_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS assets (
  rowid_pk INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  blob_id INTEGER NOT NULL REFERENCES blobs(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) <= 512),
  name_norm TEXT NOT NULL CHECK(length(name_norm) <= 512),
  ext TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'image',
  size INTEGER NOT NULL DEFAULT 0 CHECK(size >= 0),
  width INTEGER NOT NULL DEFAULT 0 CHECK(width >= 0),
  height INTEGER NOT NULL DEFAULT 0 CHECK(height >= 0),
  has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK(has_thumbnail IN (0, 1)),
  source_url TEXT NOT NULL DEFAULT '',
  published_at INTEGER,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  source_domain TEXT NOT NULL DEFAULT '',
  btime INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  modification_time INTEGER NOT NULL,
  star INTEGER NOT NULL DEFAULT 0 CHECK(star BETWEEN 0 AND 5),
  random_key INTEGER NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK(is_deleted IN (0, 1)),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assets_mod ON assets(is_deleted, modification_time DESC, rowid_pk DESC);
CREATE INDEX IF NOT EXISTS idx_assets_name ON assets(is_deleted, name COLLATE NOCASE, rowid_pk);
CREATE INDEX IF NOT EXISTS idx_assets_live_name ON assets(is_deleted, name_norm, rowid_pk);
CREATE INDEX IF NOT EXISTS idx_assets_random ON assets(is_deleted, random_key, rowid_pk);
CREATE INDEX IF NOT EXISTS idx_assets_blob ON assets(blob_id);
CREATE INDEX IF NOT EXISTS idx_assets_ext ON assets(is_deleted, ext, rowid_pk);
CREATE INDEX IF NOT EXISTS idx_assets_ext_mod ON assets(is_deleted, ext, modification_time DESC, rowid_pk DESC);
CREATE INDEX IF NOT EXISTS idx_assets_media_type ON assets(is_deleted, media_type, modification_time DESC);
CREATE INDEX IF NOT EXISTS idx_assets_media_type_mod ON assets(is_deleted, media_type, modification_time DESC, rowid_pk DESC);
CREATE INDEX IF NOT EXISTS idx_assets_star ON assets(is_deleted, star, modification_time DESC);
CREATE INDEX IF NOT EXISTS idx_assets_star_pk ON assets(is_deleted, star DESC, rowid_pk DESC);
CREATE INDEX IF NOT EXISTS idx_assets_size ON assets(is_deleted, size);
CREATE INDEX IF NOT EXISTS idx_assets_dims ON assets(is_deleted, width, height);
CREATE INDEX IF NOT EXISTS idx_assets_published ON assets(is_deleted, published_at, rowid_pk);
CREATE INDEX IF NOT EXISTS idx_assets_btime ON assets(is_deleted, btime);
CREATE INDEX IF NOT EXISTS idx_assets_mtime ON assets(is_deleted, mtime);
CREATE INDEX IF NOT EXISTS idx_assets_domain ON assets(is_deleted, source_domain) WHERE source_domain <> '';

CREATE TABLE IF NOT EXISTS note_bodies (
  asset_rowid INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  body TEXT NOT NULL
);

-- Backfilling an existing note changes full-text results without a content edit.
CREATE TRIGGER IF NOT EXISTS note_index_revision AFTER INSERT ON note_bodies BEGIN
  INSERT INTO meta(key,value) VALUES('notes_revision','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
END;

CREATE TABLE IF NOT EXISTS asset_annotations (
  asset_rowid INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  annotation TEXT NOT NULL CHECK(length(annotation) > 0 AND length(annotation) <= 20000),
  annotation_norm TEXT NOT NULL CHECK(length(annotation_norm) <= 1024)
);

CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  name_norm, annotation_norm,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK(length(name) <= 200),
  parent_id INTEGER REFERENCES folders(id) ON DELETE RESTRICT,
  depth INTEGER NOT NULL DEFAULT 0 CHECK(depth >= 0),
  order_index INTEGER NOT NULL DEFAULT 0,
  full_path TEXT NOT NULL DEFAULT '',
  cover_asset_uid TEXT REFERENCES assets(uid) ON DELETE SET NULL,
  direct_count INTEGER NOT NULL DEFAULT 0 CHECK(direct_count >= 0),
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id, order_index);
CREATE INDEX IF NOT EXISTS idx_folders_cover_asset ON folders(cover_asset_uid);

CREATE TABLE IF NOT EXISTS asset_folders (
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE RESTRICT,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE RESTRICT,
  PRIMARY KEY(asset_id, folder_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_af_folder ON asset_folders(folder_id, asset_id);

${CREATOR_DDL}

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) <= 100),
  name_norm TEXT NOT NULL UNIQUE CHECK(length(name_norm) <= 100),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_tags (
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(asset_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_at_tag ON asset_tags(tag_id, asset_id);

-- Legacy libraries accumulate changes until a reader supplies the initial snapshot.
CREATE TABLE IF NOT EXISTS library_stats (
  id INTEGER PRIMARY KEY CHECK(id=1),
  ready INTEGER NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  trash INTEGER NOT NULL DEFAULT 0,
  blobs INTEGER NOT NULL DEFAULT 0,
  tag_count INTEGER NOT NULL DEFAULT 0,
  tags_ready INTEGER NOT NULL
);
INSERT OR IGNORE INTO library_stats(id, ready, tags_ready)
  SELECT 1, NOT EXISTS(SELECT 1 FROM assets) AND NOT EXISTS(SELECT 1 FROM blobs), NOT EXISTS(SELECT 1 FROM tags);
INSERT OR IGNORE INTO meta(key, value)
  SELECT 'creator_usage_ready', CASE WHEN NOT EXISTS(SELECT 1 FROM creators) AND NOT EXISTS(SELECT 1 FROM asset_creators) THEN '1' ELSE '0' END;
CREATE TRIGGER IF NOT EXISTS stats_asset_insert AFTER INSERT ON assets BEGIN
  UPDATE library_stats SET total=total+1-NEW.is_deleted, trash=trash+NEW.is_deleted;
END;
CREATE TRIGGER IF NOT EXISTS stats_asset_delete AFTER DELETE ON assets BEGIN
  UPDATE library_stats SET total=total-1+OLD.is_deleted, trash=trash-OLD.is_deleted;
END;
CREATE TRIGGER IF NOT EXISTS stats_asset_move AFTER UPDATE OF is_deleted ON assets
WHEN OLD.is_deleted <> NEW.is_deleted BEGIN
  UPDATE library_stats SET total=total+OLD.is_deleted-NEW.is_deleted, trash=trash+NEW.is_deleted-OLD.is_deleted;
END;
CREATE TRIGGER IF NOT EXISTS stats_blob_insert AFTER INSERT ON blobs WHEN NEW.gc_state='live' BEGIN
  UPDATE library_stats SET blobs=blobs+1;
END;
CREATE TRIGGER IF NOT EXISTS stats_blob_delete AFTER DELETE ON blobs WHEN OLD.gc_state='live' BEGIN
  UPDATE library_stats SET blobs=blobs-1;
END;
CREATE TRIGGER IF NOT EXISTS stats_blob_move AFTER UPDATE OF gc_state ON blobs
WHEN OLD.gc_state <> NEW.gc_state BEGIN
  UPDATE library_stats SET blobs=blobs+(NEW.gc_state='live')-(OLD.gc_state='live');
END;

-- Existing tags are seeded on first use. New links and trash transitions
-- maintain only the affected rows, in the same transaction as the asset.
CREATE TABLE IF NOT EXISTS tag_usage (
  tag_id INTEGER PRIMARY KEY REFERENCES tags(id) ON DELETE CASCADE,
  n INTEGER NOT NULL CHECK(n>=0)
);
CREATE INDEX IF NOT EXISTS idx_tag_usage_n ON tag_usage(n DESC, tag_id);
CREATE TRIGGER IF NOT EXISTS usage_new_tag AFTER INSERT ON tags BEGIN
  INSERT INTO tag_usage VALUES(NEW.id,0);
END;
CREATE TRIGGER IF NOT EXISTS usage_link AFTER INSERT ON asset_tags
WHEN (SELECT is_deleted FROM assets WHERE rowid_pk=NEW.asset_id)=0 BEGIN
  UPDATE tag_usage SET n=n+1 WHERE tag_id=NEW.tag_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_unlink AFTER DELETE ON asset_tags
WHEN (SELECT is_deleted FROM assets WHERE rowid_pk=OLD.asset_id)=0 BEGIN
  UPDATE tag_usage SET n=n-1 WHERE tag_id=OLD.tag_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_trash AFTER UPDATE OF is_deleted ON assets
WHEN OLD.is_deleted <> NEW.is_deleted BEGIN
  UPDATE tag_usage SET n=n+OLD.is_deleted-NEW.is_deleted
    WHERE tag_id IN (SELECT tag_id FROM asset_tags WHERE asset_id=OLD.rowid_pk);
END;
-- Cascading deletes run after the parent disappears, so usage_unlink skips them.
CREATE TRIGGER IF NOT EXISTS usage_purge BEFORE DELETE ON assets WHEN OLD.is_deleted=0 BEGIN
  UPDATE tag_usage SET n=n-1 WHERE tag_id IN (SELECT tag_id FROM asset_tags WHERE asset_id=OLD.rowid_pk);
END;
CREATE TRIGGER IF NOT EXISTS usage_added AFTER INSERT ON tag_usage WHEN NEW.n>0 BEGIN
  UPDATE library_stats SET tag_count=tag_count+1;
END;
CREATE TRIGGER IF NOT EXISTS usage_changed AFTER UPDATE OF n ON tag_usage WHEN (OLD.n=0)<>(NEW.n=0) BEGIN
  UPDATE library_stats SET tag_count=tag_count+(NEW.n>0)-(OLD.n>0);
END;
CREATE TRIGGER IF NOT EXISTS usage_removed AFTER DELETE ON tag_usage WHEN OLD.n>0 BEGIN
  UPDATE library_stats SET tag_count=tag_count-1;
END;

CREATE TABLE IF NOT EXISTS tag_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  color TEXT,
  order_index INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tag_group_members (
  group_id TEXT NOT NULL REFERENCES tag_groups(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(group_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_tgm_tag ON tag_group_members(tag_id, group_id);

CREATE TABLE IF NOT EXISTS item_region_annotations (
  id TEXT PRIMARY KEY NOT NULL,
  asset_uid TEXT NOT NULL REFERENCES assets(uid) ON DELETE CASCADE,
  x REAL NOT NULL, y REAL NOT NULL, width REAL NOT NULL, height REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6ee7b7',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_region_ann_asset ON item_region_annotations(asset_uid, created_at ASC);

CREATE TABLE IF NOT EXISTS item_timeline_bookmarks (
  id TEXT PRIMARY KEY NOT NULL,
  asset_uid TEXT NOT NULL REFERENCES assets(uid) ON DELETE CASCADE,
  time_sec REAL NOT NULL, frame_index INTEGER,
  note TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6ee7b7',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timeline_bm_asset ON item_timeline_bookmarks(asset_uid, time_sec ASC);

CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  root_folder_uid TEXT NOT NULL,
  target_kind TEXT NOT NULL DEFAULT 'folder' CHECK(target_kind IN ('folder','file','creator')),
  token_hash TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  password_salt TEXT,
  allow_original_download INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked', 'paused_after_restore')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  expires_at INTEGER, revoked_at INTEGER,
  session_version INTEGER NOT NULL DEFAULT 1,
  last_accessed_at INTEGER, access_count INTEGER NOT NULL DEFAULT 0,
  CHECK(status <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS derived_jobs (
  id INTEGER PRIMARY KEY,
  blob_id INTEGER NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('thumb', 'palette', 'phash', 'design_preview')),
  variant_key TEXT NOT NULL,
  job_version INTEGER NOT NULL DEFAULT 1 CHECK(job_version >= 1),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'done', 'failed')),
  lease_owner TEXT,
  lease_expires_at INTEGER NOT NULL DEFAULT 0 CHECK(lease_expires_at >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK(next_retry_at >= 0),
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(blob_id, kind, variant_key)
);
CREATE INDEX IF NOT EXISTS idx_derived_jobs_queue ON derived_jobs(status, next_retry_at, id)
  WHERE status IN ('pending', 'failed');
CREATE INDEX IF NOT EXISTS idx_derived_jobs_lease ON derived_jobs(lease_expires_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS import_requests (
  request_key TEXT PRIMARY KEY NOT NULL,
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  asset_uid TEXT NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_import_req_created ON import_requests(created_at);
CREATE INDEX IF NOT EXISTS idx_import_req_asset ON import_requests(asset_id);
`;

export const PROTECTION_DDL_SQL = `
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('scheduled', 'manual', 'pre_restore', 'pre_upgrade')),
  vault_id TEXT NOT NULL,
  incarnation_id TEXT NOT NULL,
  vault_epoch INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('CREATING', 'PUBLISHED', 'RESTORING', 'DELETING', 'FAILED')),
  mutation_seq INTEGER,
  relative_file TEXT NOT NULL DEFAULT '',
  db_sha256 TEXT NOT NULL DEFAULT '',
  object_count INTEGER NOT NULL DEFAULT 0 CHECK(object_count >= 0),
  objects_indexed INTEGER NOT NULL DEFAULT 0 CHECK(objects_indexed IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot_objects (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size >= 0),
  PRIMARY KEY(snapshot_id, content_hash)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_snap_obj_hash ON snapshot_objects(content_hash, snapshot_id);

CREATE TABLE IF NOT EXISTS active_external_backups (
  id TEXT PRIMARY KEY NOT NULL,
  source_snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE RESTRICT,
  target_identity TEXT NOT NULL,
  mount_session_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_history (
  id TEXT PRIMARY KEY NOT NULL,
  source_snapshot_id TEXT NOT NULL,
  target_identity TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('COMPLETED', 'FAILED', 'CANCELLED')),
  finished_at INTEGER NOT NULL,
  last_error TEXT
);
`;

export const BACKUP_CATALOG_DDL_SQL = `
CREATE TABLE IF NOT EXISTS verified_objects (
  content_hash TEXT PRIMARY KEY NOT NULL CHECK(length(content_hash) = 64),
  size INTEGER NOT NULL CHECK(size >= 0),
  file_stat_sig TEXT NOT NULL DEFAULT '',
  verified_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

const REQUIRED_SCHEMA_OBJECTS: readonly string[] = (() => {
  const names = new Set<string>(["share_targets"]);
  const re = /CREATE\s+(?:VIRTUAL\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi;
  for (const ddl of [LIBRARY_DDL_SQL, CREATOR_DDL]) {
    for (const match of ddl.matchAll(re)) {
      names.add(match[1]);
    }
  }
  return [...names];
})();

const REQUIRED_META_KEYS: readonly string[] = [
  "schema_version",
  "min_reader_version",
  "vault_id",
  "incarnation_id",
  "vault_epoch",
  "hash_algorithm",
  "mutation_seq",
  "content_revision",
  "folder_revision",
  "tags_revision",
  "color_revision",
  "creator_usage_ready",
  "fts_version",
  "search_norm_version",
  "palette_algo_version",
  "phash_algo_version",
  "thumbs_audit_pending",
];

function tryFastPathLibrarySchema(db: Database.Database): {
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
} | null {
  try {
    if (Number(db.pragma("user_version", { simple: true })) !== VAULT_DB_USER_VERSION) {
      return null;
    }
    const masterRows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger')")
      .all() as Array<{ name: string; sql: string | null }>;
    const objectsByName = new Map<string, string>();
    for (const row of masterRows) {
      objectsByName.set(row.name, row.sql ?? "");
    }
    for (const required of REQUIRED_SCHEMA_OBJECTS) {
      if (!objectsByName.has(required)) return null;
    }
    const assetsSql = objectsByName.get("assets") ?? "";
    if (!assetsSql.includes("provenance_json") || !assetsSql.includes("published_at")) return null;
    if (!objectsByName.get("shares")?.includes("target_kind")) return null;
    if (!objectsByName.get("creator_sources")?.includes("'bilibili'")) return null;
    const creatorUsageSql = objectsByName.get("creator_usage") ?? "";
    if (!/\brecent\b/i.test(creatorUsageSql)) return null;
    const extraSql = objectsByName.get("creator_extra_sources") ?? "";
    if (!/PRIMARY\s+KEY\s*\(\s*creator_id\s*,\s*provider\s*,\s*tag\s*\)/i.test(extraSql)) return null;
    const healthSql = objectsByName.get("creator_source_health") ?? "";
    if (!/PRIMARY\s+KEY\s*\(\s*creator_id\s*,\s*provider\s*,\s*tag\s*\)/i.test(healthSql)) return null;
    for (const col of ["state", "reason", "checked", "elapsed", "success", "site"]) {
      if (!new RegExp(`\\b${col}\\b`, "i").test(healthSql)) return null;
    }

    const metaRows = db
      .prepare(
        `SELECT key, value FROM meta WHERE key IN (${[
          ...REQUIRED_META_KEYS,
          "extended_formats_v1",
          "native_creator_sources_v1",
          "creator_social_providers_v1",
        ]
          .map((k) => `'${k}'`)
          .join(",")})`,
      )
      .all() as Array<{ key: string; value: string }>;
    const meta = new Map<string, string>();
    for (const row of metaRows) {
      meta.set(row.key, row.value);
    }
    for (const key of REQUIRED_META_KEYS) {
      if (!meta.has(key)) return null;
    }
    if (meta.get("schema_version") !== String(VAULT_SCHEMA_VERSION)) return null;
    if (meta.get("min_reader_version") !== String(VAULT_MIN_READER_VERSION)) return null;
    if (meta.get("phash_algo_version") !== String(VAULT_PHASH_ALGO_VERSION)) return null;
    if (meta.get("extended_formats_v1") !== "1") return null;
    if (meta.get("creator_social_providers_v1") !== "1") return null;
    // migrateCreatorBindings returns false when pixie_bindings is absent, so native_creator_sources_v1 is only set if legacy bindings existed.
    if (objectsByName.has("pixie_bindings") && meta.get("native_creator_sources_v1") !== "1") return null;

    const vaultId = meta.get("vault_id") ?? "";
    const incarnationId = meta.get("incarnation_id") ?? "";
    const vaultEpoch = Number(meta.get("vault_epoch"));
    if (!vaultId || !incarnationId || !Number.isSafeInteger(vaultEpoch) || vaultEpoch < 1) {
      return null;
    }
    return { vaultId, incarnationId, vaultEpoch };
  } catch {
    return null;
  }
}

export function initLibrarySchema(db: Database.Database, opts?: { vaultId?: string }): {
  vaultId: string;
  incarnationId: string;
  vaultEpoch: number;
} {
  if (String(db.pragma("journal_mode", { simple: true })).toLowerCase() !== "wal") {
    db.pragma("journal_mode = WAL");
  }
  const syncMode = process.env.RAVEN_VAULT_SYNCHRONOUS?.toUpperCase() === "FULL" ? "FULL" : "NORMAL";
  db.pragma(`synchronous = ${syncMode}`);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("cache_size = -64000");
  db.pragma("temp_store = FILE");
  db.pragma("mmap_size = 268435456");

  const fastPath = tryFastPathLibrarySchema(db);
  if (fastPath) {
    return fastPath;
  }

  db.transaction(() => {
    const assetColumns = db.prepare("PRAGMA table_info(assets)").all() as Array<{ name: string }>;
    if (assetColumns.length && !assetColumns.some((column) => column.name === "provenance_json"))
      db.exec("ALTER TABLE assets ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}'");
    if (assetColumns.length && !assetColumns.some((column) => column.name === "published_at"))
      db.exec("ALTER TABLE assets ADD COLUMN published_at INTEGER");
    const legacy = ["creator_extra_sources","creator_source_health"].filter(table =>
      db.prepare("SELECT count(*) FROM pragma_table_info(?) WHERE pk>0").pluck().get(table) === 2);
    for (const table of legacy) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_single`);
    const old = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='creator_sources'").pluck().get();
    if (typeof old === "string" && !old.includes("'bilibili'")) {
      db.exec("ALTER TABLE creator_sources RENAME TO creator_sources_v1");
      db.exec(LIBRARY_DDL_SQL);
      db.exec("INSERT INTO creator_sources SELECT * FROM creator_sources_v1; DROP TABLE creator_sources_v1");
    } else db.exec(LIBRARY_DDL_SQL);
    // Existing shares store the target ID in root_folder_uid. Keep old links as folder shares.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('shares') WHERE name='target_kind'").get())
      db.exec("ALTER TABLE shares ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'folder' CHECK(target_kind IN ('folder','file','creator'))");
    db.exec(`CREATE VIEW IF NOT EXISTS share_targets AS
      SELECT s.*, CASE s.target_kind
        WHEN 'folder' THEN (SELECT full_path FROM folders WHERE uid=s.root_folder_uid)
        WHEN 'file' THEN (SELECT name FROM assets WHERE uid=s.root_folder_uid AND is_deleted=0)
        WHEN 'creator' THEN (SELECT name FROM creators WHERE id=s.root_folder_uid AND id NOT IN (SELECT id FROM creator_topics))
      END AS target_name FROM shares s`);
    // Older settings persisted the factory fallback list even for unrelated preference changes.
    if (legacy.includes("creator_extra_sources")) db.prepare(`UPDATE meta
      SET value=json_set(value,'$.subscription.order',json_array('gelbooru'))
      WHERE key='creator_sync_policy' AND json_extract(value,'$.subscription.mode')='priority'
      AND json_extract(value,'$.subscription.order')='["gelbooru","pixiv","gallery","danbooru"]'`).run();
    for (const table of legacy) {
      const fields=table==="creator_source_health"?"(creator_id,provider,tag,failures)":"";
      db.exec(`INSERT INTO ${table}${fields} SELECT * FROM ${table}_single; DROP TABLE ${table}_single`);
    }
    const columns = db.prepare("SELECT name FROM pragma_table_info('creator_source_health')").pluck().all();
    for (const column of ["state TEXT", "reason TEXT", "checked INTEGER", "elapsed INTEGER", "success INTEGER", "site TEXT"]) {
      if (!columns.includes(column.split(" ")[0])) db.exec("ALTER TABLE creator_source_health ADD COLUMN " + column);
    }
    const usageColumns = db.prepare("SELECT name FROM pragma_table_info('creator_usage')").pluck().all() as string[];
    if (usageColumns.length > 0 && !usageColumns.includes("recent")) {
      db.exec("ALTER TABLE creator_usage ADD COLUMN recent INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE creator_usage SET recent = updated WHERE recent = 0 AND updated > 0");
      for (const trigger of [
        "creator_usage_new",
        "creator_usage_link",
        "creator_usage_unlink",
        "creator_usage_trash",
        "creator_usage_mod",
        "creator_usage_purge",
      ]) {
        db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      }
      db.exec(CREATOR_DDL);
    }
  })();

  const upsertMeta = db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)");
  const updatePhashVersion = db.prepare("UPDATE meta SET value = @version WHERE key = 'phash_algo_version' AND value <> @version");
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");

  const vaultId = (getMeta.get("vault_id") as { value: string } | undefined)?.value ?? opts?.vaultId ?? randomUUID();
  const incarnationId = (getMeta.get("incarnation_id") as { value: string } | undefined)?.value ?? randomUUID();

  const defaults: Array<[string, string]> = [
    ["schema_version", String(VAULT_SCHEMA_VERSION)],
    ["min_reader_version", String(VAULT_MIN_READER_VERSION)],
    ["vault_id", vaultId],
    ["incarnation_id", incarnationId],
    ["vault_epoch", "1"],
    ["hash_algorithm", "sha256"],
    ["mutation_seq", "0"],
    ["content_revision", "0"],
    ["folder_revision", "0"],
    ["tags_revision", "0"],
    ["color_revision", "0"],
    ["fts_version", String(VAULT_FTS_VERSION)],
    ["search_norm_version", VAULT_SEARCH_NORM_VERSION],
    ["palette_algo_version", String(VAULT_PALETTE_ALGO_VERSION)],
    ["phash_algo_version", String(VAULT_PHASH_ALGO_VERSION)],
    ["thumbs_audit_pending", "0"],
  ];

  const tx = db.transaction(() => {
    for (const [k, v] of defaults) {
      upsertMeta.run(k, v);
    }
    if (!getMeta.get("extended_formats_v1")) {
      // Earlier imports defaulted to "image" even for documents and models.
      db.function("vault_media_type", { deterministic: true }, (ext: unknown) => classifyMediaType(String(ext)));
      db.exec(`UPDATE assets SET media_type = vault_media_type(ext)
        WHERE media_type IN ('image', 'other') AND vault_media_type(ext) NOT IN (media_type, 'other')`);
      upsertMeta.run("extended_formats_v1", "1");
    }
    if (!getMeta.get("native_creator_sources_v1") && migrateCreatorBindings(db)) {
      upsertMeta.run("native_creator_sources_v1", "1");
    }
    if (!getMeta.get("creator_social_providers_v1")) {
      const migratedProvidersByCreator = new Map<string, Set<string>>();
      const globalMigrated = new Set<string>();
      const recordMigrated = (creatorId: string, provider: string) => {
        globalMigrated.add(provider);
        const set = migratedProvidersByCreator.get(creatorId) ?? new Set<string>();
        set.add(provider);
        migratedProvidersByCreator.set(creatorId, set);
      };
      const socialProviders = new Set(["x", "misskey", "mastodon", "bluesky", "bilibili"]);
      const primaryRows = db.prepare("SELECT creator_id, tag, progress FROM creator_sources WHERE provider='gallery'").all() as Array<{ creator_id: string; tag: string; progress: string }>;
      const updatePrimary = db.prepare("UPDATE creator_sources SET provider=?, tag=?, progress=? WHERE creator_id=?");
      for (const row of primaryRows) {
        const parsed = parseCreatorHomepageUrl(row.tag);
        if (!parsed || !socialProviders.has(parsed.provider)) continue;
        let nextProgress = row.progress;
        try {
          const obj = JSON.parse(row.progress) as Record<string, unknown>;
          if (obj && typeof obj === "object" && obj.sourceSync && typeof obj.sourceSync === "object") {
            const syncMap = obj.sourceSync as Record<string, unknown>;
            if (syncMap.gallery && !syncMap[parsed.provider]) {
              syncMap[parsed.provider] = syncMap.gallery;
            }
            nextProgress = JSON.stringify(obj);
          }
        } catch { /* keep raw progress */ }
        updatePrimary.run(parsed.provider, parsed.tag, nextProgress, row.creator_id);
        recordMigrated(row.creator_id, parsed.provider);
      }

      const extraRows = db.prepare("SELECT creator_id, tag, last_sync FROM creator_extra_sources WHERE provider='gallery'").all() as Array<{ creator_id: string; tag: string; last_sync: string | null }>;
      const insertExtra = db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag,last_sync) VALUES (?,?,?,?)");
      const deleteExtra = db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider='gallery' AND tag=?");
      const readCursor = db.prepare("SELECT last_post_id FROM creator_extra_cursors WHERE creator_id=? AND provider='gallery' AND tag=?");
      const insertCursor = db.prepare("INSERT OR IGNORE INTO creator_extra_cursors(creator_id,provider,tag,last_post_id) VALUES (?,?,?,?)");
      const deleteCursor = db.prepare("DELETE FROM creator_extra_cursors WHERE creator_id=? AND provider='gallery' AND tag=?");
      const healthRows = db.prepare("SELECT creator_id, tag, failures, state, reason, checked, elapsed, success, site FROM creator_source_health WHERE provider='gallery'").all() as Array<{
        creator_id: string; tag: string; failures: number; state: string | null; reason: string | null; checked: number | null; elapsed: number | null; success: number | null; site: string | null;
      }>;
      const insertHealth = db.prepare("INSERT OR IGNORE INTO creator_source_health(creator_id,provider,tag,failures,state,reason,checked,elapsed,success,site) VALUES (?,?,?,?,?,?,?,?,?,?)");
      const deleteHealth = db.prepare("DELETE FROM creator_source_health WHERE creator_id=? AND provider='gallery' AND tag=?");

      for (const row of extraRows) {
        const parsed = parseCreatorHomepageUrl(row.tag);
        if (!parsed || !socialProviders.has(parsed.provider)) continue;
        insertExtra.run(row.creator_id, parsed.provider, parsed.tag, row.last_sync);
        deleteExtra.run(row.creator_id, row.tag);
        const cursor = readCursor.pluck().get(row.creator_id, row.tag) as string | null | undefined;
        if (cursor !== undefined) {
          insertCursor.run(row.creator_id, parsed.provider, parsed.tag, cursor);
          deleteCursor.run(row.creator_id, row.tag);
        }
        recordMigrated(row.creator_id, parsed.provider);
      }
      for (const row of healthRows) {
        const parsed = parseCreatorHomepageUrl(row.tag);
        if (!parsed || !socialProviders.has(parsed.provider)) continue;
        insertHealth.run(row.creator_id, parsed.provider, parsed.tag, row.failures, row.state, row.reason, row.checked, row.elapsed, row.success, row.site);
        deleteHealth.run(row.creator_id, row.tag);
      }

      const remainingGallery = new Set<string>(
        db.prepare("SELECT creator_id FROM creator_sources WHERE provider='gallery' UNION SELECT creator_id FROM creator_extra_sources WHERE provider='gallery'").pluck().all() as string[],
      );
      const expandOrder = (order: string[], additions: readonly string[], keepGallery: boolean): string[] => {
        if (!order.includes("gallery") || additions.length === 0) return order;
        const next: string[] = [];
        for (const item of order) {
          if (item === "gallery") {
            for (const add of additions) if (!next.includes(add)) next.push(add);
            if (keepGallery && !next.includes("gallery")) next.push("gallery");
          } else if (!next.includes(item)) {
            next.push(item);
          }
        }
        return next;
      };
      const subRows = db.prepare("SELECT creator_id, policy FROM creator_subscription").all() as Array<{ creator_id: string; policy: string }>;
      const updateSub = db.prepare("UPDATE creator_subscription SET policy=? WHERE creator_id=?");
      for (const row of subRows) {
        const adds = [...(migratedProvidersByCreator.get(row.creator_id) ?? [])];
        if (!adds.length) continue;
        try {
          const policy = JSON.parse(row.policy) as { order?: string[] };
          if (Array.isArray(policy.order) && policy.order.includes("gallery")) {
            policy.order = expandOrder(policy.order, adds, remainingGallery.has(row.creator_id));
            updateSub.run(JSON.stringify(policy), row.creator_id);
          }
        } catch { /* ignore malformed policy */ }
      }
      const globalRaw = getMeta.get("creator_sync_policy") as { value: string } | undefined;
      if (globalRaw && globalMigrated.size > 0) {
        try {
          const policy = JSON.parse(globalRaw.value) as { subscription?: { order?: string[] } };
          if (policy.subscription && Array.isArray(policy.subscription.order) && policy.subscription.order.includes("gallery")) {
            policy.subscription.order = expandOrder(policy.subscription.order, [...globalMigrated], remainingGallery.size > 0);
            db.prepare("UPDATE meta SET value=? WHERE key='creator_sync_policy'").run(JSON.stringify(policy));
          }
        } catch { /* ignore malformed global policy */ }
      }
      upsertMeta.run("creator_social_providers_v1", "1");
    }
    // Existing Vaults keep their cache rows, but the metadata must announce the
    // algorithm currently used by readers so versioned derived data can refresh.
    updatePhashVersion.run({ version: String(VAULT_PHASH_ALGO_VERSION) });
  });
  tx();
  db.pragma(`user_version = ${VAULT_DB_USER_VERSION}`);

  const epochRow = getMeta.get("vault_epoch") as { value: string };
  return {
    vaultId,
    incarnationId,
    vaultEpoch: Number(epochRow.value),
  };
}

export function initProtectionSchema(db: Database.Database): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(PROTECTION_DDL_SQL);
}

export function initBackupCatalogSchema(db: Database.Database): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.exec(BACKUP_CATALOG_DDL_SQL);
}
