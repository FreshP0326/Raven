import { decodeProvenance } from "./source-provenance.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { readFolderTree } from "./folder-tree.js";
import {
  PHASH_ALGO_VERSION,
  type EagleFolder,
  type EagleItem,
  type GalleryStoredItem,
  type MediaStoredItem,
  type StoredItem,
  type StoredRegionAnnotation,
  type StoredTimelineBookmark,
  type SimilarityArtistFolder,
  type SimilarityCachedPhash,
  type SimilaritySourceItem,
} from "./types.js";
import { decodeCursor, encodeCursor } from "./lib/cursor.js";
import { deltaE2000, matchesEagleColor, matchesEagleGrayscale, normalizePalettes, parseStoredPalettes, rgbToLab, serializePalettes } from "./lib/color.js";
import { scanAnchor } from "./similarity-anchor.js";
import { classifyMediaType, GALLERY_IMAGE_EXTENSIONS, IMAGE_EXTENSIONS, normalizeSourceDomain, normalizeTag, previewCapabilityFor, type MediaType } from "./media-types.js";
import { parseSearchQuery, type SearchClause, type SearchExpression, type SearchField } from "./search-query.js";
import { optimizeDatabaseConnection, QueryCacheManager, IndexHintBuilder } from "./db-optimizations.js";

interface ItemRow {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  aspect_ratio: number;
  btime: number;
  mtime: number;
  modification_time: number;
  is_deleted: number;
  tags_json: string;
  folders_json: string;
  annotation: string;
  source_url: string;
  provenance_json: string;
  palette: string | null;
  palettes_json: string;
  palette0_rgb: number | null;
  palette0_ratio: number | null;
  palette0_l: number | null;
  palette0_a: number | null;
  palette0_b: number | null;
  palette1_rgb: number | null;
  palette1_ratio: number | null;
  palette1_l: number | null;
  palette1_a: number | null;
  palette1_b: number | null;
  thumbnail_path: string | null;
  original_path: string | null;
  random_key: number;
  star: number;
  source_domain: string;
  media_type: MediaType;
  has_thumbnail: number;
}

interface GalleryRow {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  aspect_ratio: number;
  btime: number;
  modification_time: number;
  palette: string | null;
  star: number;
  media_type: MediaType;
}

export interface ItemQuery {
  sharedItemId?: string;
  limit: number;
  cursor?: string;
  query?: string;
  search?: SearchExpression;
  folder?: string;
  sort: "newest" | "oldest" | "btime" | "name" | "size" | "rating" | "ext" | "random";
  order?: "asc" | "desc";
  imagesOnly: boolean;
  includeSubfolders?: boolean;
  randomSeed?: number;
  shapes?: ShapeFilterKey[];
  customShapeWidth?: number;
  customShapeHeight?: number;
  color?: readonly [number, number, number];
  colorAccuracy?: number;
  grayscale?: boolean;
  trash?: boolean;
}

export interface SearchSuggestionValue {
  value: string;
  label: string;
  count: number;
}

export type ShapeFilterKey =
  | "landscape"
  | "portrait"
  | "square"
  | "panoramic-landscape"
  | "panoramic-portrait"
  | "4:3"
  | "3:4"
  | "16:9"
  | "9:16"
  | "custom";

export interface ShapeCounts {
  landscape: number;
  portrait: number;
  square: number;
  "panoramic-landscape": number;
  "panoramic-portrait": number;
  "4:3": number;
  "3:4": number;
  "16:9": number;
  "9:16": number;
}

export interface ItemPage {
  items: GalleryStoredItem[];
  nextCursor: string | null;
}

export interface VerificationItem {
  id: string;
  name: string;
  ext: string;
  thumbnailPath: string | null;
  originalPath: string | null;
}

export interface ReconciliationItem {
  id: string;
  isDeleted: boolean;
}

export interface StoredShare {
  id: string;
  name: string;
  rootFolderId: string;
  targetKind: "file" | "folder";
  rootFolderPath: string | null;
  tokenHash: string;
  passwordHash: string | null;
  passwordSalt: string | null;
  allowOriginalDownload: boolean;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  sessionVersion: number;
  lastAccessedAt: number | null;
  accessCount: number;
}

function indexedPaletteValues(palettes: ReturnType<typeof normalizePalettes>): Record<string, number | null> {
  const values: Record<string, number | null> = {};
  for (const index of [0, 1] as const) {
    const palette = palettes[index];
    const prefix = `palette${index}`;
    if (!palette) {
      values[`${prefix}Rgb`] = null;
      values[`${prefix}Ratio`] = null;
      values[`${prefix}L`] = null;
      values[`${prefix}A`] = null;
      values[`${prefix}B`] = null;
      continue;
    }
    const [red, green, blue] = palette.color;
    const [lightness, a, b] = rgbToLab(palette.color);
    values[`${prefix}Rgb`] = (red << 16) | (green << 8) | blue;
    values[`${prefix}Ratio`] = palette.ratio;
    values[`${prefix}L`] = lightness;
    values[`${prefix}A`] = a;
    values[`${prefix}B`] = b;
  }
  return values;
}

export class ViewerDatabase {
  private readonly db: Database.Database;
  private mediaItemStatement: Database.Statement | null = null;
  private mediaItemWithDeletedStatement: Database.Statement | null = null;
  private readonly queryCache: QueryCacheManager;
  private localMutationRevision = 0;

  constructor(readonly path: string) {
    this.db = new Database(path);

    optimizeDatabaseConnection(this.db);

    this.queryCache = new QueryCacheManager();

    this.db.function("eagle_color_match", { deterministic: true }, (
      palettesJson: unknown,
      legacyPalette: unknown,
      red: unknown,
      green: unknown,
      blue: unknown,
      accuracy: unknown,
    ) => {
      const target = [Number(red), Number(green), Number(blue)] as const;
      if (target.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) return 0;
      const parsedAccuracy = Number(accuracy);
      const safeAccuracy = Number.isFinite(parsedAccuracy) ? Math.min(40, Math.max(5, parsedAccuracy)) : 20;
      return matchesEagleColor(parseStoredPalettes(palettesJson, legacyPalette), target, safeAccuracy) ? 1 : 0;
    });
    this.db.function("eagle_grayscale_match", { deterministic: true }, (palettesJson: unknown, legacyPalette: unknown) => (
      matchesEagleGrayscale(parseStoredPalettes(palettesJson, legacyPalette)) ? 1 : 0
    ));
    this.db.function("delta_e_2000", { deterministic: true }, (
      firstL: unknown, firstA: unknown, firstB: unknown,
      secondL: unknown, secondA: unknown, secondB: unknown,
    ) => deltaE2000(
      [Number(firstL), Number(firstA), Number(firstB)],
      [Number(secondL), Number(secondA), Number(secondB)],
    ));
    this.db.function("viewer_media_type", { deterministic: true }, (extension: unknown) => classifyMediaType(String(extension ?? "")));
    this.db.function("viewer_source_domain", { deterministic: true }, (url: unknown) => normalizeSourceDomain(String(url ?? "")));
    this.db.function("viewer_normalize_tag", { deterministic: true }, (tag: unknown) => normalizeTag(String(tag ?? "")));
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private noteQueryMutation(foldersChanged = false): void {
    this.db.prepare(`
      INSERT INTO meta(key, value) VALUES('content_revision', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
    `).run();
    if (foldersChanged) {
      this.db.prepare(`
        INSERT INTO meta(key, value) VALUES('folder_revision', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
      `).run();
    }
    this.localMutationRevision += 1;
    this.queryCache.invalidateAll();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ext TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        aspect_ratio REAL NOT NULL DEFAULT 1,
        btime INTEGER NOT NULL DEFAULT 0,
        mtime INTEGER NOT NULL DEFAULT 0,
        modification_time INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        folders_json TEXT NOT NULL DEFAULT '[]',
        annotation TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        provenance_json TEXT NOT NULL DEFAULT '{}',
        palette TEXT,
        palettes_json TEXT NOT NULL DEFAULT '[]',
        palette0_rgb INTEGER,
        palette0_ratio REAL,
        palette0_l REAL,
        palette0_a REAL,
        palette0_b REAL,
        palette1_rgb INTEGER,
        palette1_ratio REAL,
        palette1_l REAL,
        palette1_a REAL,
        palette1_b REAL,
        thumbnail_path TEXT,
        original_path TEXT,
        star INTEGER NOT NULL DEFAULT 0,
        source_domain TEXT NOT NULL DEFAULT '',
        media_type TEXT NOT NULL DEFAULT 'image',
        has_thumbnail INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS note_bodies (
        id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_items_modified ON items(modification_time DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_items_name ON items(name COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS idx_items_ext ON items(ext);
      CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(is_deleted);
      CREATE TABLE IF NOT EXISTS item_folders (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL,
        PRIMARY KEY(item_id, folder_id)
      );
      CREATE INDEX IF NOT EXISTS idx_item_folders_folder ON item_folders(folder_id, item_id);
      CREATE TABLE IF NOT EXISTS item_folder_scope (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL,
        modification_time INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(item_id, folder_id)
      );
      CREATE INDEX IF NOT EXISTS idx_scope_folder_modified
        ON item_folder_scope(folder_id, modification_time DESC, item_id DESC);
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT,
        depth INTEGER NOT NULL,
        order_index INTEGER NOT NULL,
        full_path TEXT NOT NULL DEFAULT '',
        cover_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS media_cache_entries (
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('thumbnail', 'preview')),
        relative_path TEXT NOT NULL,
        source_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(item_id, kind)
      );
      CREATE TABLE IF NOT EXISTS shares (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_folder_id TEXT NOT NULL,
        target_kind TEXT NOT NULL DEFAULT 'folder' CHECK(target_kind IN ('file','folder')),
        token_hash TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        password_salt TEXT,
        allow_original_download INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        session_version INTEGER NOT NULL DEFAULT 1,
        last_accessed_at INTEGER,
        access_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_shares_active ON shares(revoked_at, expires_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(id UNINDEXED, name, tags, annotation, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS item_tags (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        tag_normalized TEXT NOT NULL,
        PRIMARY KEY(item_id, tag_normalized)
      );
      CREATE INDEX IF NOT EXISTS idx_item_tags_value ON item_tags(tag_normalized, item_id);
      CREATE INDEX IF NOT EXISTS idx_item_tags_item ON item_tags(item_id, tag_normalized);
      CREATE TABLE IF NOT EXISTS item_region_annotations (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        width REAL NOT NULL,
        height REAL NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6ee7b7',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_region_annotations_item ON item_region_annotations(item_id, created_at ASC);
      CREATE TABLE IF NOT EXISTS item_timeline_bookmarks (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        time_sec REAL NOT NULL,
        frame_index INTEGER,
        note TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6ee7b7',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timeline_bookmarks_item ON item_timeline_bookmarks(item_id, time_sec ASC, created_at ASC);
      CREATE TABLE IF NOT EXISTS item_phash (
        item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        phash_version INTEGER NOT NULL DEFAULT 0,
        modification_time INTEGER NOT NULL,
        thumbnail_path TEXT NOT NULL DEFAULT '',
        hash_hi INTEGER NOT NULL,
        hash_lo INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const phashColumns = this.db.prepare("PRAGMA table_info(item_phash)").all() as Array<{ name: string }>;
    if (!phashColumns.some((column) => column.name === "phash_version")) {
      this.db.exec("ALTER TABLE item_phash ADD COLUMN phash_version INTEGER NOT NULL DEFAULT 0");
    }
    const folderColumns = this.db.prepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>;
    if (!folderColumns.some((column) => column.name === "full_path")) {
      this.db.exec("ALTER TABLE folders ADD COLUMN full_path TEXT NOT NULL DEFAULT ''");
    }
    if (!folderColumns.some((column) => column.name === "cover_id")) {
      this.db.exec("ALTER TABLE folders ADD COLUMN cover_id TEXT NOT NULL DEFAULT ''");
    }
    const itemColumns = this.db.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>;
    if (!itemColumns.some((column) => column.name === "random_key")) {
      this.db.exec("ALTER TABLE items ADD COLUMN random_key INTEGER NOT NULL DEFAULT 0");
    }
    if (!itemColumns.some((column) => column.name === "palettes_json")) {
      this.db.exec("ALTER TABLE items ADD COLUMN palettes_json TEXT NOT NULL DEFAULT '[]'");
    }
    for (const [name, definition] of [
      ["star", "INTEGER NOT NULL DEFAULT 0"],
      ["provenance_json", "TEXT NOT NULL DEFAULT '{}'"],
      ["source_domain", "TEXT NOT NULL DEFAULT ''"],
      ["media_type", "TEXT NOT NULL DEFAULT 'image'"],
      ["has_thumbnail", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      if (!itemColumns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE items ADD COLUMN ${name} ${definition}`);
    }
    for (const [name, type] of [
      ["palette0_rgb", "INTEGER"], ["palette0_ratio", "REAL"], ["palette0_l", "REAL"], ["palette0_a", "REAL"], ["palette0_b", "REAL"],
      ["palette1_rgb", "INTEGER"], ["palette1_ratio", "REAL"], ["palette1_l", "REAL"], ["palette1_a", "REAL"], ["palette1_b", "REAL"],
    ] as const) {
      if (!itemColumns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE items ADD COLUMN ${name} ${type}`);
    }
    const directFolderColumns = this.db.prepare("PRAGMA table_info(item_folders)").all() as Array<{ name: string }>;
    if (!directFolderColumns.some((column) => column.name === "random_key")) {
      this.db.exec("ALTER TABLE item_folders ADD COLUMN random_key INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('shares') WHERE name='target_kind'").get())
      this.db.exec("ALTER TABLE shares ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'folder' CHECK(target_kind IN ('file','folder'))");
    this.db.exec(`CREATE VIEW IF NOT EXISTS share_targets AS
      SELECT s.*, CASE WHEN s.target_kind='file' THEN
        (SELECT name FROM items WHERE id=s.root_folder_id AND is_deleted=0)
        ELSE f.full_path END AS root_folder_path
      FROM shares s LEFT JOIN folders f ON f.id = s.root_folder_id`);
    const scopeColumns = this.db.prepare("PRAGMA table_info(item_folder_scope)").all() as Array<{ name: string }>;
    if (!scopeColumns.some((column) => column.name === "random_key")) {
      this.db.exec("ALTER TABLE item_folder_scope ADD COLUMN random_key INTEGER NOT NULL DEFAULT 0");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_items_random ON items(random_key, id);
      CREATE INDEX IF NOT EXISTS idx_item_folders_folder_random ON item_folders(folder_id, random_key, item_id);
      CREATE INDEX IF NOT EXISTS idx_scope_folder_random ON item_folder_scope(folder_id, random_key, item_id);
      CREATE INDEX IF NOT EXISTS idx_items_size ON items(size);
      CREATE INDEX IF NOT EXISTS idx_items_width ON items(width);
      CREATE INDEX IF NOT EXISTS idx_items_height ON items(height);
      CREATE INDEX IF NOT EXISTS idx_items_btime ON items(btime);
      CREATE INDEX IF NOT EXISTS idx_items_mtime ON items(mtime);
      CREATE INDEX IF NOT EXISTS idx_items_star ON items(star, modification_time DESC);
      CREATE INDEX IF NOT EXISTS idx_items_source_domain ON items(source_domain, id);
      CREATE INDEX IF NOT EXISTS idx_items_media_type ON items(media_type, modification_time DESC);
      CREATE INDEX IF NOT EXISTS idx_items_has_thumbnail ON items(has_thumbnail, id);
    `);
    if (this.getMeta("metadata_derived_version") !== "1") {
      const rebuild = this.db.transaction(() => {
        this.db.exec(`
          UPDATE items SET
            source_domain = viewer_source_domain(source_url),
            media_type = viewer_media_type(ext),
            has_thumbnail = CASE WHEN thumbnail_path IS NOT NULL AND thumbnail_path <> '' THEN 1 ELSE has_thumbnail END;
          DELETE FROM item_tags;
          INSERT OR IGNORE INTO item_tags(item_id, tag, tag_normalized)
          SELECT i.id, CAST(j.value AS TEXT), viewer_normalize_tag(CAST(j.value AS TEXT))
          FROM items i, json_each(i.tags_json) j
          WHERE viewer_normalize_tag(CAST(j.value AS TEXT)) <> '';
          INSERT INTO meta(key, value) VALUES('metadata_derived_version', '1')
          ON CONFLICT(key) DO UPDATE SET value=excluded.value;
        `);
      });
      rebuild();
    }
    if (this.getMeta("media_type_audio_3d_version") !== "1" || !this.getMeta("extended_formats_v1")) {
      const backfill = this.db.transaction(() => {
        this.db.exec(`
          UPDATE items SET media_type = viewer_media_type(ext)
          WHERE media_type <> viewer_media_type(ext);
          INSERT INTO meta(key, value) VALUES('media_type_audio_3d_version', '1'), ('extended_formats_v1', '1')
          ON CONFLICT(key) DO UPDATE SET value=excluded.value;
        `);
      });
      backfill();
    }
  }

  countItems(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM items WHERE is_deleted = 0").get() as { count: number };
    return row.count;
  }

  countDeletedItems(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM items WHERE is_deleted = 1").get() as { count: number };
    return row.count;
  }

  listDeletedItemIds(): string[] {
    const rows = this.db.prepare("SELECT id FROM items WHERE is_deleted = 1").all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  countImageItems(): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM items
      WHERE is_deleted = 0 AND ext IN ('jpg','jpeg','png','webp','avif','svg','bmp','gif')
    `).get() as { count: number };
    return row.count;
  }

  countFolders(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM folders").get() as { count: number };
    return row.count;
  }

  countItemsInFolder(folderId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM item_folders f
      JOIN items i ON i.id = f.item_id
      WHERE f.folder_id = ? AND i.is_deleted = 0
    `).get(folderId) as { count: number };
    return row.count;
  }

  getItemIds(): Set<string> {
    const rows = this.db.prepare("SELECT id FROM items").all() as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  getActiveItemIds(): Set<string> {
    const rows = this.db.prepare("SELECT id FROM items WHERE is_deleted = 0").all() as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  countMetadataBackfillItems(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM items WHERE is_deleted = 0").get() as { count: number };
    return row.count;
  }

  getMetadataBackfillBatch(afterId: string, limit: number): Array<{ id: string }> {
    return this.db.prepare(`
      SELECT id FROM items WHERE is_deleted = 0 AND id > ? ORDER BY id LIMIT ?
    `).all(afterId, Math.min(500, Math.max(1, limit))) as Array<{ id: string }>;
  }

  getReconciliationItems(afterId = "", limit = 5_000): ReconciliationItem[] {
    const rows = this.db.prepare("SELECT id, is_deleted FROM items WHERE id > ? ORDER BY id LIMIT ?")
      .all(afterId, Math.min(5_000, Math.max(1, limit))) as Array<{ id: string; is_deleted: number }>;
    return rows.map((row) => ({ id: row.id, isDeleted: row.is_deleted === 1 }));
  }

  getItemIdsInFolder(folderId: string): Set<string> {
    const rows = this.db.prepare(`
      SELECT item_id AS id FROM item_folders
      WHERE folder_id = ?
    `).all(folderId) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  getVerificationBatch(afterId: string, limit: number): VerificationItem[] {
    return this.db.prepare(`
      SELECT id, name, ext, thumbnail_path, original_path
      FROM items
      WHERE is_deleted = 0
        AND ext IN ('jpg','jpeg','png','webp','avif','svg','bmp','gif')
        AND id > ?
      ORDER BY id
      LIMIT ?
    `).all(afterId, Math.min(Math.max(limit, 1), 2_000)).map((row) => {
      const item = row as { id: string; name: string; ext: string; thumbnail_path: string | null; original_path: string | null };
      return {
        id: item.id,
        name: item.name,
        ext: item.ext,
        thumbnailPath: item.thumbnail_path,
        originalPath: item.original_path,
      };
    });
  }

  getArtistFolders(folderId?:string|null): SimilarityArtistFolder[] {
    if(folderId?.startsWith("item:"))return [{id:folderId,name:"当前图片",path:"当前图片"}];
    if(folderId)return this.db.prepare("SELECT id,name,full_path AS path FROM folders WHERE id=?").all(folderId) as SimilarityArtistFolder[];
    return this.db.prepare(`
      SELECT child.id, child.name, child.full_path AS path
      FROM folders child
      JOIN folders parent ON parent.id = child.parent_id
      WHERE parent.name = '0X_画师分类'
      ORDER BY child.full_path COLLATE NOCASE
    `).all() as SimilarityArtistFolder[];
  }

  scanAnchor(id: string, threshold: number) {
    return scanAnchor(this.db, "eagle", id, threshold, PHASH_ALGO_VERSION, classifyMediaType);
  }

  getSimilarityItems(folderId: string): SimilaritySourceItem[] {
    if(folderId.startsWith("item:"))return this.db.prepare(`SELECT id,name,ext,size,width,height,
      modification_time AS modificationTime,star AS rating,is_deleted AS isDeleted,thumbnail_path AS thumbnailPath
      FROM items WHERE is_deleted=0`).all() as SimilaritySourceItem[];
    const scope = this.getFolderScope(folderId, true);
    if (scope.length === 0) return [];
    if (scope.length === 1) {
      return this.db.prepare(`
        SELECT i.id, i.name, i.ext, i.size, i.width, i.height,
          i.modification_time AS modificationTime, i.star AS rating, i.is_deleted AS isDeleted, i.thumbnail_path AS thumbnailPath
        FROM item_folders itemFolder
        JOIN items i ON i.id = itemFolder.item_id
        WHERE itemFolder.folder_id = ? AND i.is_deleted = 0
      `).all(scope[0]) as SimilaritySourceItem[];
    }
    const placeholders = scope.map(() => "?").join(",");
    return this.db.prepare(`
      SELECT DISTINCT i.id, i.name, i.ext, i.size, i.width, i.height,
        i.modification_time AS modificationTime, i.star AS rating, i.is_deleted AS isDeleted, i.thumbnail_path AS thumbnailPath
      FROM item_folders itemFolder
      JOIN items i ON i.id = itemFolder.item_id
      WHERE i.is_deleted = 0 AND itemFolder.folder_id IN (${placeholders})
    `).all(...scope) as SimilaritySourceItem[];
  }

  getCachedPhashes(itemIds: readonly string[]): Map<string, SimilarityCachedPhash> {
    const result = new Map<string, SimilarityCachedPhash>();
    if (itemIds.length === 0) return result;
    const chunkSize = 900;
    for (let offset = 0; offset < itemIds.length; offset += chunkSize) {
      const batch = itemIds.slice(offset, offset + chunkSize);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.db.prepare(`
        SELECT item_id AS itemId, modification_time AS modificationTime,
          thumbnail_path AS thumbnailPath, hash_hi AS hashHi, hash_lo AS hashLo
        FROM item_phash
        WHERE item_id IN (${placeholders}) AND phash_version = ?
      `).all(...batch, PHASH_ALGO_VERSION) as SimilarityCachedPhash[];
      for (const row of rows) {
        result.set(row.itemId, {
          itemId: row.itemId,
          modificationTime: row.modificationTime,
          thumbnailPath: row.thumbnailPath,
          hashHi: row.hashHi >>> 0,
          hashLo: row.hashLo >>> 0,
        });
      }
    }
    return result;
  }

  getPendingPhashItems(afterId: string | null, limit: number): SimilaritySourceItem[] {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const imageExtensions = [...IMAGE_EXTENSIONS];
    const placeholders = imageExtensions.map(() => "?").join(",");
    return this.db.prepare(`
      SELECT i.id, i.name, i.ext, i.size, i.width, i.height,
        i.modification_time AS modificationTime, i.star AS rating, i.is_deleted AS isDeleted,
        i.thumbnail_path AS thumbnailPath
      FROM items i
      LEFT JOIN item_phash p ON p.item_id = i.id
      WHERE i.media_type = 'image' AND i.is_deleted = 0
        AND lower(ltrim(trim(i.ext), '.')) IN (${placeholders})
        AND (i.has_thumbnail = 1 OR (i.thumbnail_path IS NOT NULL AND i.thumbnail_path <> ''))
        AND (p.item_id IS NULL OR abs(p.phash_version) <> ? OR p.modification_time <> i.modification_time
          OR p.thumbnail_path <> COALESCE(i.thumbnail_path, ''))
        AND (? IS NULL OR i.id > ?)
      ORDER BY i.id
      LIMIT ?
    `).all(...imageExtensions, PHASH_ALGO_VERSION, afterId, afterId, safeLimit) as SimilaritySourceItem[];
  }

  saveCachedPhashes(entries: readonly SimilarityCachedPhash[]): void {
    if (entries.length === 0) return;
    const statement = this.db.prepare(`
      INSERT INTO item_phash (item_id, phash_version, modification_time, thumbnail_path, hash_hi, hash_lo, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        phash_version = excluded.phash_version,
        modification_time = excluded.modification_time,
        thumbnail_path = excluded.thumbnail_path,
        hash_hi = excluded.hash_hi,
        hash_lo = excluded.hash_lo,
        updated_at = excluded.updated_at
    `);
    const now = Date.now();
    const transaction = this.db.transaction((batch: readonly SimilarityCachedPhash[]) => {
      for (const entry of batch) {
        statement.run(entry.itemId, entry.failed ? -PHASH_ALGO_VERSION : PHASH_ALGO_VERSION, entry.modificationTime, entry.thumbnailPath, entry.hashHi >>> 0, entry.hashLo >>> 0, now);
      }
    });
    transaction(entries);
  }

  getFolderScope(folderId: string, includeSubfolders: boolean): string[] {
    if (!includeSubfolders) return [folderId];
    const rows = this.db.prepare(`
      WITH RECURSIVE descendants(id) AS (
        SELECT id FROM folders WHERE id = ?
        UNION ALL
        SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
      )
      SELECT id FROM descendants
    `).all(folderId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  backupTo(destination: string): Promise<void> {
    return this.db.backup(destination).then(() => undefined);
  }

  quickCheck(): string {
    const row = this.db.prepare("PRAGMA quick_check").get() as Record<string, string> | undefined;
    return row ? Object.values(row)[0] ?? "unknown" : "unknown";
  }

  upsertItems(items: EagleItem[], updateSearch = true, updateFolderScope = true): void {
    const upsert = this.db.prepare(`
      INSERT INTO items (
        id,name,ext,size,width,height,aspect_ratio,btime,mtime,modification_time,is_deleted,
        tags_json,folders_json,annotation,source_url,provenance_json,palette,palettes_json,
        palette0_rgb,palette0_ratio,palette0_l,palette0_a,palette0_b,
        palette1_rgb,palette1_ratio,palette1_l,palette1_a,palette1_b,random_key,
        star,source_domain,media_type,has_thumbnail,thumbnail_path,original_path
      ) VALUES (
        @id,@name,@ext,@size,@width,@height,@aspectRatio,@btime,@mtime,@modificationTime,@isDeleted,
        @tagsJson,@foldersJson,@annotation,@sourceUrl,@provenanceJson,@palette,@palettesJson,
        @palette0Rgb,@palette0Ratio,@palette0L,@palette0A,@palette0B,
        @palette1Rgb,@palette1Ratio,@palette1L,@palette1A,@palette1B,@randomKey,
        COALESCE(@star, 0),@sourceDomain,@mediaType,COALESCE(@hasThumbnail, 0),@thumbnailPath,@originalPath
      ) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, ext=excluded.ext, size=excluded.size, width=excluded.width,
        height=excluded.height, aspect_ratio=excluded.aspect_ratio, btime=excluded.btime,
        mtime=excluded.mtime, modification_time=excluded.modification_time,
        is_deleted=excluded.is_deleted, tags_json=excluded.tags_json,
        folders_json=excluded.folders_json, annotation=excluded.annotation,
        source_url=excluded.source_url,
        provenance_json=CASE WHEN excluded.provenance_json <> '{}' THEN excluded.provenance_json ELSE items.provenance_json END,
        palette=COALESCE(excluded.palette, items.palette),
        palettes_json=CASE WHEN excluded.palettes_json = '[]' THEN items.palettes_json ELSE excluded.palettes_json END,
        palette0_rgb=COALESCE(excluded.palette0_rgb, items.palette0_rgb),
        palette0_ratio=COALESCE(excluded.palette0_ratio, items.palette0_ratio),
        palette0_l=COALESCE(excluded.palette0_l, items.palette0_l),
        palette0_a=COALESCE(excluded.palette0_a, items.palette0_a),
        palette0_b=COALESCE(excluded.palette0_b, items.palette0_b),
        palette1_rgb=COALESCE(excluded.palette1_rgb, items.palette1_rgb),
        palette1_ratio=COALESCE(excluded.palette1_ratio, items.palette1_ratio),
        palette1_l=COALESCE(excluded.palette1_l, items.palette1_l),
        palette1_a=COALESCE(excluded.palette1_a, items.palette1_a),
        palette1_b=COALESCE(excluded.palette1_b, items.palette1_b),
        random_key=excluded.random_key,
        star=COALESCE(@star, items.star),
        source_domain=excluded.source_domain,
        media_type=excluded.media_type,
        has_thumbnail=COALESCE(@hasThumbnail, items.has_thumbnail),
        thumbnail_path=COALESCE(@thumbnailPath, items.thumbnail_path),
        original_path=COALESCE(@originalPath, items.original_path)
    `);
    const deleteFolders = this.db.prepare("DELETE FROM item_folders WHERE item_id = ?");
    const insertFolder = this.db.prepare("INSERT OR IGNORE INTO item_folders(item_id, folder_id, random_key) VALUES(?, ?, ?)");
    const deleteFts = this.db.prepare("DELETE FROM items_fts WHERE id = ?");
    const insertFts = this.db.prepare("INSERT INTO items_fts(id, name, tags, annotation) VALUES(?, ?, ?, ?)");
    const deleteTags = this.db.prepare("DELETE FROM item_tags WHERE item_id = ?");
    const insertTag = this.db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, tag_normalized) VALUES(?, ?, ?)");
    const deleteScope = this.db.prepare("DELETE FROM item_folder_scope WHERE item_id = ?");
    const insertScope = this.db.prepare(`
      WITH RECURSIVE ancestors(id) AS (
        SELECT folder_id FROM item_folders WHERE item_id = ?
        UNION
        SELECT f.parent_id FROM folders f JOIN ancestors a ON f.id = a.id WHERE f.parent_id IS NOT NULL
      )
      INSERT OR REPLACE INTO item_folder_scope(item_id, folder_id, modification_time, random_key)
      SELECT ?, id, ?, ? FROM ancestors
    `);

    const transaction = this.db.transaction((batch: EagleItem[]) => {
      for (const item of batch) {
        const width = Math.max(0, Number(item.width) || 0);
        const height = Math.max(0, Number(item.height) || 0);
        const tags = Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : [];
        const folders = Array.isArray(item.folders) ? item.folders.filter((folder): folder is string => typeof folder === "string") : [];
        const palettes = normalizePalettes(item.palettes);
        const paletteColor = palettes[0]?.color;
        const palette = paletteColor ? `rgb(${paletteColor.join(",")})` : null;
        const paletteIndex = indexedPaletteValues(palettes);
        const randomKey = this.randomKey(item.id);
        const modificationTime = Number(item.modificationTime ?? item.lastModified ?? item.mtime) || 0;
        const extension = (item.ext || "").toLowerCase();
        const sourceUrl = item.url || "";
        upsert.run({
          id: item.id,
          name: item.name || item.id,
          ext: extension,
          size: Number(item.size) || 0,
          width,
          height,
          aspectRatio: width > 0 && height > 0 ? width / height : 1,
          btime: Number(item.btime) || 0,
          mtime: Number(item.mtime) || 0,
          modificationTime,
          isDeleted: item.isDeleted ? 1 : 0,
          tagsJson: JSON.stringify(tags),
          foldersJson: JSON.stringify(folders),
          annotation: item.annotation || "",
          sourceUrl,
          provenanceJson: JSON.stringify(item.provenance ?? {}),
          palette,
          palettesJson: JSON.stringify(palettes),
          ...paletteIndex,
          randomKey,
          star: typeof item.star === "number" && Number.isFinite(item.star)
            ? Math.max(0, Math.min(5, Math.round(item.star)))
            : (typeof item.star === "boolean" ? (item.star ? 1 : 0) : null),
          sourceDomain: normalizeSourceDomain(sourceUrl),
          mediaType: classifyMediaType(extension),
          hasThumbnail: typeof item.hasThumbnail === "boolean" ? (item.hasThumbnail ? 1 : 0) : null,
          thumbnailPath: typeof item.thumbnailPath === "string" ? item.thumbnailPath : null,
          originalPath: typeof item.originalPath === "string" ? item.originalPath : null,
        });
        deleteFolders.run(item.id);
        for (const folder of folders) insertFolder.run(item.id, folder, randomKey);
        if (updateSearch) {
          deleteFts.run(item.id);
          deleteTags.run(item.id);
          if (!item.isDeleted) insertFts.run(item.id, item.name || item.id, tags.join(" "), item.annotation || "");
          for (const tag of tags) {
            const normalized = normalizeTag(tag);
            if (normalized) insertTag.run(item.id, tag, normalized);
          }
        }
        if (updateFolderScope) {
          deleteScope.run(item.id);
          if (!item.isDeleted) insertScope.run(item.id, item.id, modificationTime, randomKey);
        }
      }
      this.noteQueryMutation(true);
    });
    transaction(items);
  }

  updateItemPalettes(items: EagleItem[]): void {
    const update = this.db.prepare(`
      UPDATE items SET
        palette = @palette, palettes_json = @palettesJson,
        palette0_rgb = @palette0Rgb, palette0_ratio = @palette0Ratio,
        palette0_l = @palette0L, palette0_a = @palette0A, palette0_b = @palette0B,
        palette1_rgb = @palette1Rgb, palette1_ratio = @palette1Ratio,
        palette1_l = @palette1L, palette1_a = @palette1A, palette1_b = @palette1B
      WHERE id = @id
    `);
    const transaction = this.db.transaction((batch: EagleItem[]) => {
      for (const item of batch) {
        const palettes = normalizePalettes(item.palettes);
        if (palettes.length === 0) continue;
        const color = palettes[0]?.color;
        update.run({
          id: item.id,
          palette: color ? `rgb(${color.join(",")})` : null,
          palettesJson: serializePalettes(palettes),
          ...indexedPaletteValues(palettes),
        });
      }
    });
    transaction(items);
    this.noteQueryMutation();
  }

  rebuildLegacyColorIndex(): void {
    const rows = this.db.prepare(`
      SELECT id, palette, palettes_json FROM items
      WHERE palette0_l IS NULL AND palette IS NOT NULL AND is_deleted = 0
    `).all() as Array<{ id: string; palette: string; palettes_json: string }>;
    const update = this.db.prepare(`
      UPDATE items SET
        palette0_rgb = @palette0Rgb, palette0_ratio = @palette0Ratio,
        palette0_l = @palette0L, palette0_a = @palette0A, palette0_b = @palette0B,
        palette1_rgb = @palette1Rgb, palette1_ratio = @palette1Ratio,
        palette1_l = @palette1L, palette1_a = @palette1A, palette1_b = @palette1B
      WHERE id = @id
    `);
    const transaction = this.db.transaction(() => {
      for (const row of rows) {
        const palettes = parseStoredPalettes(row.palettes_json, row.palette);
        if (palettes.length > 0) update.run({ id: row.id, ...indexedPaletteValues(palettes) });
      }
    });
    transaction();
    this.noteQueryMutation();
  }

  rebuildSearchIndex(): void {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM items_fts").run();
      this.db.prepare(`
        INSERT INTO items_fts(id, name, tags, annotation)
        SELECT id, name, COALESCE((SELECT group_concat(value, ' ') FROM json_each(tags_json)), ''), annotation
        FROM items WHERE is_deleted = 0
      `).run();
      this.db.prepare("DELETE FROM item_tags").run();
      this.db.prepare(`
        INSERT OR IGNORE INTO item_tags(item_id, tag, tag_normalized)
        SELECT i.id, CAST(j.value AS TEXT), viewer_normalize_tag(CAST(j.value AS TEXT))
        FROM items i, json_each(i.tags_json) j
        WHERE i.is_deleted = 0 AND viewer_normalize_tag(CAST(j.value AS TEXT)) <> ''
      `).run();
    });
    transaction();
    this.noteQueryMutation();
  }

  rebuildFolderScope(): void {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM item_folder_scope").run();
      this.db.prepare(`
        WITH RECURSIVE ancestry(descendant_id, ancestor_id) AS (
          SELECT id, id FROM folders
          UNION ALL
          SELECT a.descendant_id, f.parent_id
          FROM ancestry a
          JOIN folders f ON f.id = a.ancestor_id
          WHERE f.parent_id IS NOT NULL
        )
        INSERT OR IGNORE INTO item_folder_scope(item_id, folder_id, modification_time, random_key)
        SELECT m.item_id, a.ancestor_id, i.modification_time, i.random_key
        FROM item_folders m
        JOIN ancestry a ON a.descendant_id = m.folder_id
        JOIN items i ON i.id = m.item_id
        WHERE i.is_deleted = 0
      `).run();
    });
    transaction();
    this.noteQueryMutation();
  }

  rebuildRandomKeys(): void {
    const rows = this.db.prepare("SELECT id FROM items").all() as Array<{ id: string }>;
    const update = this.db.prepare("UPDATE items SET random_key = ? WHERE id = ?");
    const transaction = this.db.transaction(() => {
      for (const row of rows) update.run(this.randomKey(row.id), row.id);
      this.db.prepare(`
        UPDATE item_folders
        SET random_key = COALESCE((SELECT i.random_key FROM items i WHERE i.id = item_folders.item_id), 0)
      `).run();
      this.db.prepare(`
        UPDATE item_folder_scope
        SET random_key = COALESCE((SELECT i.random_key FROM items i WHERE i.id = item_folder_scope.item_id), 0)
      `).run();
    });
    transaction();
    this.noteQueryMutation();
  }

  markDeleted(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE items SET is_deleted = 1 WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM items_fts WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM item_folder_scope WHERE item_id = ?").run(id);
      this.noteQueryMutation(true);
    })();
  }

  updateItemsMetadata(updates: Array<{
    id: string;
    tags?: string[];
    annotation?: string;
    sourceUrl?: string;
    provenance?: import("./source-provenance.js").SourceProvenance;
    rating?: number;
    modificationTime?: number;
  }>): void {
    if (updates.length === 0) return;
    const selectCurrent = this.db.prepare(
      "SELECT name, tags_json, annotation, source_url, provenance_json, star, modification_time, is_deleted FROM items WHERE id = ?",
    );
    const updateItem = this.db.prepare(`
      UPDATE items
      SET tags_json = @tagsJson,
          annotation = @annotation,
          source_url = @sourceUrl,
          provenance_json = @provenanceJson,
          source_domain = @sourceDomain,
          star = @star,
          modification_time = @modificationTime
      WHERE id = @id
    `);
    const deleteFts = this.db.prepare("DELETE FROM items_fts WHERE id = ?");
    const insertFts = this.db.prepare("INSERT INTO items_fts(id, name, tags, annotation) VALUES(?, ?, ?, ?)");
    const deleteTags = this.db.prepare("DELETE FROM item_tags WHERE item_id = ?");
    const insertTag = this.db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, tag_normalized) VALUES(?, ?, ?)");
    const updateScope = this.db.prepare("UPDATE item_folder_scope SET modification_time = ? WHERE item_id = ?");

    const transaction = this.db.transaction(() => {
      for (const entry of updates) {
        const current = selectCurrent.get(entry.id) as {
          name: string;
          tags_json: string;
          annotation: string;
          source_url: string;
          provenance_json: string;
          star: number;
          modification_time: number;
          is_deleted: number;
        } | undefined;
        if (!current) continue;
        const nextTags = entry.tags !== undefined ? entry.tags : (JSON.parse(current.tags_json) as string[]);
        const nextAnnotation = entry.annotation !== undefined ? entry.annotation : current.annotation;
        const nextSourceUrl = entry.sourceUrl !== undefined ? entry.sourceUrl : current.source_url;
        const nextRating = entry.rating !== undefined
          ? Math.max(0, Math.min(5, Math.round(entry.rating)))
          : Math.max(0, Math.min(5, Math.round(current.star)));
        const modificationTime = entry.modificationTime ?? current.modification_time;
        updateItem.run({
          id: entry.id,
          tagsJson: JSON.stringify(nextTags),
          annotation: nextAnnotation,
          sourceUrl: nextSourceUrl,
          provenanceJson: entry.provenance !== undefined ? JSON.stringify(entry.provenance) : current.provenance_json,
          sourceDomain: normalizeSourceDomain(nextSourceUrl),
          star: nextRating,
          modificationTime,
        });
        if (!current.is_deleted) {
          if (entry.tags !== undefined || entry.annotation !== undefined) {
            deleteFts.run(entry.id);
            insertFts.run(entry.id, current.name, nextTags.join(" "), nextAnnotation);
          }
          if (entry.tags !== undefined) {
            deleteTags.run(entry.id);
            for (const tag of nextTags) {
              const normalized = normalizeTag(tag);
              if (normalized) insertTag.run(entry.id, tag, normalized);
            }
          }
          if (entry.modificationTime !== undefined) {
            updateScope.run(modificationTime, entry.id);
          }
        }
      }
      this.noteQueryMutation(false);
    });
    transaction();
  }

  getItemsByIds(ids: string[]): StoredItem[] {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const results: StoredItem[] = [];
    const chunkSize = 200;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db.prepare(`SELECT * FROM items WHERE is_deleted = 0 AND id IN (${placeholders})`).all(...chunk) as ItemRow[];
      for (const row of rows) results.push(this.rowToItem(row));
    }
    return results;
  }

  getItemIdsByTag(tag: string): string[] {
    const normalized = normalizeTag(tag);
    if (!normalized) return [];
    const rows = this.db.prepare(`
      SELECT it.item_id AS id
      FROM item_tags it
      JOIN items i ON i.id = it.item_id
      WHERE i.is_deleted = 0 AND it.tag_normalized = ?
    `).all(normalized) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  countTags(rootFolderId?: string | null): number {
    if (rootFolderId) {
      const row = this.db.prepare(`
        SELECT COUNT(DISTINCT it.tag_normalized) AS count
        FROM item_tags it
        JOIN items i ON i.id = it.item_id
        JOIN item_folder_scope s ON s.item_id = i.id AND s.folder_id = ?
        WHERE i.is_deleted = 0
      `).get(rootFolderId) as { count: number };
      return Number(row.count);
    }
    if (this.countDeletedItems() === 0) {
      const row = this.db.prepare("SELECT COUNT(DISTINCT tag_normalized) AS count FROM item_tags").get() as { count: number };
      return Number(row.count);
    }
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT it.tag_normalized) AS count
      FROM item_tags it
      JOIN items i ON i.id = it.item_id
      WHERE i.is_deleted = 0
    `).get() as { count: number };
    return Number(row.count);
  }

  listTagsOverview(rootFolderId?: string | null): {
    tags: Array<{ tag: string; count: number }>;
    totalTaggedItems: number;
    totalUntaggedItems: number;
  } {
    if (rootFolderId) {
      const tags = this.db.prepare(`
        SELECT MIN(it.tag) AS tag, COUNT(*) AS count
        FROM item_tags it
        JOIN items i ON i.id = it.item_id
        JOIN item_folder_scope s ON s.item_id = i.id AND s.folder_id = ?
        WHERE i.is_deleted = 0
        GROUP BY it.tag_normalized
        ORDER BY count DESC, tag COLLATE NOCASE ASC
      `).all(rootFolderId) as Array<{ tag: string; count: number }>;
      const totals = this.db.prepare(`
        SELECT
          SUM(CASE WHEN EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id) THEN 1 ELSE 0 END) AS tagged,
          SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id) THEN 1 ELSE 0 END) AS untagged
        FROM items i
        JOIN item_folder_scope s ON s.item_id = i.id AND s.folder_id = ?
        WHERE i.is_deleted = 0
      `).get(rootFolderId) as { tagged: number | null; untagged: number | null };
      return {
        tags,
        totalTaggedItems: Number(totals?.tagged ?? 0),
        totalUntaggedItems: Number(totals?.untagged ?? 0),
      };
    }
    const tags = this.db.prepare(`
      SELECT MIN(it.tag) AS tag, COUNT(*) AS count
      FROM item_tags it
      JOIN items i ON i.id = it.item_id
      WHERE i.is_deleted = 0
      GROUP BY it.tag_normalized
      ORDER BY count DESC, tag COLLATE NOCASE ASC
    `).all() as Array<{ tag: string; count: number }>;
    const totals = this.db.prepare(`
      SELECT
        SUM(CASE WHEN EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id) THEN 1 ELSE 0 END) AS tagged,
        SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id) THEN 1 ELSE 0 END) AS untagged
      FROM items i
      WHERE i.is_deleted = 0
    `).get() as { tagged: number | null; untagged: number | null };
    return {
      tags,
      totalTaggedItems: Number(totals?.tagged ?? 0),
      totalUntaggedItems: Number(totals?.untagged ?? 0),
    };
  }

  markDeletedMany(ids: string[]): void {
    const update = this.db.prepare("UPDATE items SET is_deleted = 1 WHERE id = ?");
    const removeSearch = this.db.prepare("DELETE FROM items_fts WHERE id = ?");
    const removeScope = this.db.prepare("DELETE FROM item_folder_scope WHERE item_id = ?");
    const transaction = this.db.transaction((itemIds: string[]) => {
      for (const id of itemIds) {
        update.run(id);
        removeSearch.run(id);
        removeScope.run(id);
      }
      this.noteQueryMutation(true);
    });
    transaction(ids);
  }

  restoreItemsMany(items: Array<string | { id: string; modificationTime?: number }>): void {
    if (items.length === 0) return;
    const update = this.db.prepare("UPDATE items SET is_deleted = 0, modification_time = COALESCE(?, modification_time) WHERE id = ? AND is_deleted = 1");
    const selectItem = this.db.prepare(`
      SELECT id, name, tags_json, annotation, modification_time, random_key
      FROM items WHERE id = ? AND is_deleted = 0
    `);
    const deleteFts = this.db.prepare("DELETE FROM items_fts WHERE id = ?");
    const insertFts = this.db.prepare("INSERT INTO items_fts(id, name, tags, annotation) VALUES(?, ?, ?, ?)");
    const deleteTags = this.db.prepare("DELETE FROM item_tags WHERE item_id = ?");
    const insertTag = this.db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, tag_normalized) VALUES(?, ?, ?)");
    const deleteScope = this.db.prepare("DELETE FROM item_folder_scope WHERE item_id = ?");
    const insertScope = this.db.prepare(`
      WITH RECURSIVE ancestors(id) AS (
        SELECT folder_id FROM item_folders WHERE item_id = ?
        UNION
        SELECT f.parent_id FROM folders f JOIN ancestors a ON f.id = a.id WHERE f.parent_id IS NOT NULL
      )
      INSERT OR REPLACE INTO item_folder_scope(item_id, folder_id, modification_time, random_key)
      SELECT ?, id, ?, ? FROM ancestors
    `);
    const transaction = this.db.transaction((entries: Array<string | { id: string; modificationTime?: number }>) => {
      let restored = 0;
      for (const entry of entries) {
        const id = typeof entry === "string" ? entry : entry.id;
        const modificationTime = typeof entry === "string" ? null : (entry.modificationTime ?? null);
        const result = update.run(modificationTime, id);
        if (result.changes === 0) continue;
        restored += 1;
        const row = selectItem.get(id) as {
          id: string; name: string; tags_json: string; annotation: string; modification_time: number; random_key: number;
        } | undefined;
        if (!row) throw new Error(`Unable to rebuild restored item ${id}`);
        const tags = this.parseStringArray(row.tags_json);
        deleteFts.run(id);
        insertFts.run(id, row.name || id, tags.join(" "), row.annotation || "");
        deleteTags.run(id);
        for (const tag of tags) {
          const normalized = normalizeTag(tag);
          if (normalized) insertTag.run(id, tag, normalized);
        }
        deleteScope.run(id);
        insertScope.run(id, id, row.modification_time, row.random_key);
      }
      if (restored > 0) this.noteQueryMutation(true);
    });
    transaction(items);
  }

  purgeItems(ids: string[]): void {
    if (ids.length === 0) return;
    const removeFts = this.db.prepare("DELETE FROM items_fts WHERE id = ?");
    const removeCache = this.db.prepare("DELETE FROM media_cache_entries WHERE item_id = ?");
    const removeBookmarks = this.db.prepare("DELETE FROM item_timeline_bookmarks WHERE item_id = ?");
    const removeItem = this.db.prepare("DELETE FROM items WHERE id = ?");
    const transaction = this.db.transaction((itemIds: string[]) => {
      for (const id of itemIds) {
        removeFts.run(id);
        removeCache.run(id);
        removeBookmarks.run(id);
        removeItem.run(id);
      }
      this.noteQueryMutation(true);
    });
    transaction(ids);
  }

  purgeDeletedItems(ids: string[]): void {
    if (ids.length === 0) return;
    const removeFts = this.db.prepare("DELETE FROM items_fts WHERE id = ? AND EXISTS (SELECT 1 FROM items WHERE id = ? AND is_deleted = 1)");
    const removeCache = this.db.prepare("DELETE FROM media_cache_entries WHERE item_id = ? AND EXISTS (SELECT 1 FROM items WHERE id = ? AND is_deleted = 1)");
    const removeBookmarks = this.db.prepare("DELETE FROM item_timeline_bookmarks WHERE item_id = ? AND EXISTS (SELECT 1 FROM items WHERE id = ? AND is_deleted = 1)");
    const removeItem = this.db.prepare("DELETE FROM items WHERE id = ? AND is_deleted = 1");
    const transaction = this.db.transaction((itemIds: string[]) => {
      for (const id of itemIds) {
        removeFts.run(id, id);
        removeCache.run(id, id);
        removeBookmarks.run(id, id);
        removeItem.run(id);
      }
      this.noteQueryMutation(true);
    });
    transaction(ids);
  }

  purgeAllDeletedItems(): number {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM items_fts WHERE id IN (SELECT id FROM items WHERE is_deleted = 1)").run();
      this.db.prepare("DELETE FROM media_cache_entries WHERE item_id IN (SELECT id FROM items WHERE is_deleted = 1)").run();
      this.db.prepare("DELETE FROM item_timeline_bookmarks WHERE item_id IN (SELECT id FROM items WHERE is_deleted = 1)").run();
      const info = this.db.prepare("DELETE FROM items WHERE is_deleted = 1").run();
      if (info.changes > 0) this.noteQueryMutation(true);
      return info.changes;
    });
    return transaction();
  }

  updatePaths(id: string, thumbnailPath: string | null, originalPath: string | null): void {
    this.db.prepare("UPDATE items SET thumbnail_path = ?, original_path = ?, has_thumbnail = ? WHERE id = ?")
      .run(thumbnailPath, originalPath, thumbnailPath ? 1 : 0, id);
    this.noteQueryMutation();
  }

  clearMediaPaths(id: string): void {
    this.db.prepare("UPDATE items SET thumbnail_path = NULL, original_path = NULL, has_thumbnail = 0 WHERE id = ?").run(id);
    this.noteQueryMutation();
  }

  upsertMediaCache(itemId: string, kind: "thumbnail" | "preview", relativePath: string, sourceVersion: number, createdAt = Date.now()): void {
    this.db.prepare(`
      INSERT INTO media_cache_entries(item_id, kind, relative_path, source_version, created_at)
      VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(item_id, kind) DO UPDATE SET
        relative_path=excluded.relative_path,
        source_version=excluded.source_version,
        created_at=excluded.created_at
      WHERE excluded.source_version >= media_cache_entries.source_version
    `).run(itemId, kind, relativePath, sourceVersion, createdAt);
  }

  getMediaCache(itemId: string, kind: "thumbnail" | "preview"): { relativePath: string; sourceVersion: number } | null {
    const row = this.db.prepare(`
      SELECT relative_path AS relativePath, source_version AS sourceVersion
      FROM media_cache_entries WHERE item_id = ? AND kind = ?
    `).get(itemId, kind) as { relativePath: string; sourceVersion: number } | undefined;
    return row ?? null;
  }

  listShares(): StoredShare[] {
    const rows = this.db.prepare(`
      SELECT * FROM share_targets s
      ORDER BY s.created_at DESC
    `).all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToShare(row));
  }

  getShareById(id: string): StoredShare | null {
    const row = this.db.prepare(`
      SELECT * FROM share_targets s
      WHERE s.id = ?
    `).get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToShare(row) : null;
  }

  getShareByTokenHash(tokenHash: string): StoredShare | null {
    const row = this.db.prepare(`
      SELECT * FROM share_targets s
      WHERE s.token_hash = ?
    `).get(tokenHash) as Record<string, unknown> | undefined;
    return row ? this.rowToShare(row) : null;
  }

  createShare(input: {
    targetKind?: "file" | "folder";
    id: string;
    name: string;
    rootFolderId: string;
    tokenHash: string;
    passwordHash: string | null;
    passwordSalt: string | null;
    allowOriginalDownload: boolean;
    createdAt: number;
    expiresAt: number | null;
  }): StoredShare {
    this.db.prepare(`
      INSERT INTO shares (
        id, name, root_folder_id, target_kind, token_hash, password_hash, password_salt,
        allow_original_download, created_at, updated_at, expires_at
      ) VALUES (@id, @name, @rootFolderId, @targetKind, @tokenHash, @passwordHash, @passwordSalt,
        @allowOriginalDownload, @createdAt, @createdAt, @expiresAt)
    `).run({ ...input, targetKind: input.targetKind ?? "folder", allowOriginalDownload: input.allowOriginalDownload ? 1 : 0 });
    const share = this.getShareById(input.id);
    if (!share) throw new Error("分享创建失败");
    return share;
  }

  updateShare(id: string, input: {
    name: string;
    rootFolderId: string;
    expiresAt: number | null;
    allowOriginalDownload: boolean;
    passwordHash: string | null;
    passwordSalt: string | null;
    incrementSessionVersion: boolean;
    updatedAt: number;
  }): StoredShare | null {
    this.db.prepare(`
      UPDATE shares SET
        name = @name, root_folder_id = @rootFolderId, expires_at = @expiresAt,
        allow_original_download = @allowOriginalDownload,
        password_hash = @passwordHash, password_salt = @passwordSalt,
        session_version = session_version + @versionIncrement,
        updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id,
      ...input,
      allowOriginalDownload: input.allowOriginalDownload ? 1 : 0,
      versionIncrement: input.incrementSessionVersion ? 1 : 0,
    });
    return this.getShareById(id);
  }

  rotateShareToken(id: string, tokenHash: string, updatedAt: number): StoredShare | null {
    this.db.prepare(`
      UPDATE shares SET token_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?
    `).run(tokenHash, updatedAt, id);
    return this.getShareById(id);
  }

  revokeShare(id: string, revokedAt: number): StoredShare | null {
    this.db.prepare(`
      UPDATE shares SET revoked_at = ?, updated_at = ?, session_version = session_version + 1 WHERE id = ?
    `).run(revokedAt, revokedAt, id);
    return this.getShareById(id);
  }

  recordShareAccess(id: string, accessedAt: number): void {
    this.db.prepare(`
      UPDATE shares SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?
    `).run(accessedAt, id);
  }

  replaceFolders(folders: EagleFolder[]): void {
    const remove = this.db.prepare("DELETE FROM folders");
    const insert = this.db.prepare("INSERT INTO folders(id,name,parent_id,depth,order_index,full_path,cover_id) VALUES(?,?,?,?,?,?,?)");
    const transaction = this.db.transaction(() => {
      remove.run();
      let order = 0;
      const walk = (nodes: EagleFolder[], parentId: string | null, depth: number, parentPath: string): void => {
        for (const folder of nodes) {
          const fullPath = parentPath ? `${parentPath} / ${folder.name}` : folder.name;
          insert.run(folder.id, folder.name, parentId, depth, order++, fullPath, folder.coverId ?? "");
          if (Array.isArray(folder.children)) walk(folder.children, folder.id, depth + 1, fullPath);
        }
      };
      walk(folders, null, 0, "");
      this.noteQueryMutation(true);
    });
    transaction();
  }

  getFolderByName(name: string): { id: string; name: string } | null {
    const row = this.db.prepare("SELECT id, name FROM folders WHERE name = ? ORDER BY depth, order_index LIMIT 1").get(name) as { id: string; name: string } | undefined;
    return row ?? null;
  }

  getFolderById(id: string): { id: string; name: string; path: string } | null {
    const row = this.db.prepare("SELECT id, name, full_path AS path FROM folders WHERE id = ?").get(id) as { id: string; name: string; path: string } | undefined;
    return row ?? null;
  }

  getFolderPaths(folderIds: readonly string[]): string[] {
    if (folderIds.length === 0) return [];
    const readFolder = this.db.prepare("SELECT full_path FROM folders WHERE id = ?");
    return folderIds.flatMap((folderId) => {
      const row = readFolder.get(folderId) as { full_path: string } | undefined;
      return row?.full_path ? [row.full_path] : [];
    });
  }

  getFolderDetails(folderIds: readonly string[], rootFolderId: string | null = null): Array<{ id: string; path: string }> {
    return folderIds.flatMap((folderId) => {
      if (rootFolderId && !this.isFolderWithin(rootFolderId, folderId)) return [];
      const folder = this.getFolderById(folderId);
      return folder ? [{ id: folder.id, path: folder.path }] : [];
    });
  }

  isFolderWithin(rootFolderId: string, folderId: string): boolean {
    const row = this.db.prepare(`
      WITH RECURSIVE descendants(id) AS (
        SELECT id FROM folders WHERE id = ?
        UNION ALL
        SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
      )
      SELECT 1 AS allowed FROM descendants WHERE id = ? LIMIT 1
    `).get(rootFolderId, folderId) as { allowed: number } | undefined;
    return Boolean(row);
  }

  isItemInFolderScope(itemId: string, rootFolderId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS allowed FROM item_folder_scope WHERE item_id = ? AND folder_id = ? LIMIT 1").get(itemId, rootFolderId) as { allowed: number } | undefined;
    return Boolean(row);
  }

  countItemsInFolderScope(rootFolderId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM item_folder_scope WHERE folder_id = ?").get(rootFolderId) as { count: number };
    return row.count;
  }

  getFolderTree(rootFolderId?: string, includeCounts = true): EagleFolder[] {
    return readFolderTree(this.db, rootFolderId, includeCounts);
  }

  getFolderSnapshotRevision(): string {
    return `folders-v3:${this.getMeta("folder_revision") ?? "0"}`;
  }

  getContentRevision(): string {
    return this.getMeta("content_revision") ?? "0";
  }

  private indexedNotesRevision?: string;
  async indexNotes(read: (id: string) => Promise<string>) {
    const revision = this.getContentRevision();
    if (this.indexedNotesRevision === revision) return;
    const rows = this.db.prepare("SELECT i.id, i.modification_time AS version FROM items i LEFT JOIN note_bodies n ON n.id=i.id WHERE i.ext='txt' AND i.is_deleted=0 AND (n.version IS NULL OR i.modification_time<>n.version)").all() as { id: string; version: number }[];
    if (!rows.length) { this.indexedNotesRevision = revision; return; }
    const save = this.db.prepare("INSERT OR REPLACE INTO note_bodies(id,version,body) SELECT id,?,? FROM items WHERE id=? AND modification_time=?");
    for (let offset = 0; offset < rows.length; offset += 16) {
      const batch = await Promise.all(rows.slice(offset, offset + 16).map(async row => ({
        ...row, body: await read(row.id).catch(() => null),
      })));
      this.db.transaction(() => {
        for (const { id, version, body } of batch) if (body !== null) save.run(version, body.normalize("NFKC").toLowerCase(), id, version);
      })();
    }
    this.indexedNotesRevision = revision;
    this.queryCache.invalidateAll();
  }

  noteSaved(id: string, text: string, stamp: number) {
    this.db.transaction(() => {
      this.db.prepare("UPDATE items SET size=?,mtime=?,modification_time=? WHERE id=? AND ext='txt'").run(Buffer.byteLength(text), stamp, stamp, id);
      this.db.prepare("INSERT OR REPLACE INTO note_bodies(id,version,body) VALUES(?,?,?)").run(id, stamp, text.normalize("NFKC").toLowerCase());
      this.noteQueryMutation();
    })();
  }

  private appendTextMatches(terms: string[], where: string[], params: Array<string | number>) {
    const body = terms.map(() => "instr(body, ?) > 0").join(" AND ");
    where.push("i.id IN (SELECT id FROM items_fts WHERE items_fts MATCH ? UNION SELECT id FROM note_bodies WHERE " + body + ")");
    params.push(this.toFtsQuery(terms), ...terms.map(term => term.normalize("NFKC").toLowerCase()));
  }

  getItem(id: string, includeDeleted = false): StoredItem | null {
    const sql = includeDeleted ? "SELECT * FROM items WHERE id = ?" : "SELECT * FROM items WHERE id = ? AND is_deleted = 0";
    const row = this.db.prepare(sql).get(id) as ItemRow | undefined;
    return row ? this.rowToItem(row) : null;
  }

  getMediaItem(id: string, includeDeleted = false): MediaStoredItem | null {
    const statement = includeDeleted
      ? (this.mediaItemWithDeletedStatement ??= this.db.prepare(`
          SELECT id, name, ext, size, width, height, mtime, modification_time, thumbnail_path, original_path, media_type
          FROM items WHERE id = ?
        `))
      : (this.mediaItemStatement ??= this.db.prepare(`
          SELECT id, name, ext, size, width, height, mtime, modification_time, thumbnail_path, original_path, media_type
          FROM items WHERE id = ? AND is_deleted = 0
        `));
    const row = statement.get(id) as {
      id: string; name: string; ext: string; size: number; width: number; height: number; mtime: number;
      modification_time: number; thumbnail_path: string | null; original_path: string | null; media_type: MediaType;
    } | undefined;
    return row ? {
      id: row.id,
      name: row.name,
      ext: row.ext,
      width: row.width,
      height: row.height,
      mtime: row.mtime,
      modificationTime: row.modification_time,
      thumbnailPath: row.thumbnail_path,
      originalPath: row.original_path,
      size: row.size,
      mediaType: row.media_type,
      previewCapability: previewCapabilityFor(row.ext),
    } : null;
  }

  getLibrarySnapshotRevision(): string {
    return [
      this.getMeta("mtime_marker") ?? "0",
      this.getMeta("library_structure_version") ?? "0",
      this.getMeta("indexed_count") ?? this.getMeta("expected_count") ?? "0",
      String(this.countFolders()),
      String(this.db.pragma("data_version", { simple: true })),
      String(this.localMutationRevision),
    ].join(":");
  }

  queryItems(options: ItemQuery): ItemPage {
    const cursor = decodeCursor(options.cursor);
    const limit = Math.min(Math.max(options.limit, 1), 120);

    // 获取当前数据库版本用于缓存
    const revision = this.getLibrarySnapshotRevision();

    // 尝试从缓存获取结果
    const cached = this.queryCache.getQuery(options, revision);
    if (cached) {
      return cached;
    }

    const params: Array<string | number> = [];
    const isTrash = Boolean(options.trash);
    const where = [isTrash ? "i.is_deleted = 1" : "i.is_deleted = 0"];
    const search = options.search ?? parseSearchQuery(options.query ?? "");
    let joins = "";
    let randomColumn = "i.random_key";

    // 使用索引提示优化器选择最佳索引
    const from = IndexHintBuilder.selectIndexForQuery({
      hasFolder: Boolean(options.folder),
      includeSubfolders: Boolean(options.includeSubfolders),
      sort: options.sort,
      hasSearchFilters: this.hasSearchFilters(search),
      trash: isTrash,
    });

    // 如果使用文件夹作用域查询，需要调整 from 和 joins
    let actualFrom = from;
    if (options.folder && options.includeSubfolders && from.includes("item_folder_scope")) {
      actualFrom = from;
      joins = " JOIN items i ON i.id = scope.item_id";
      randomColumn = "scope.random_key";
    } else if (options.folder && !options.includeSubfolders && options.sort === "random" && from.includes("item_folders")) {
      actualFrom = from;
      joins = " JOIN items i ON i.id = direct_folder.item_id";
      randomColumn = "direct_folder.random_key";
    } else {
      actualFrom = from;
    }

    if (options.imagesOnly) {
      where.push(`i.ext IN (${[...GALLERY_IMAGE_EXTENSIONS, ...(search.textTerms.length ? ["txt"] : [])].map((extension) => `'${extension}'`).join(",")})`);
    }
    if (options.folder) {
      if (options.includeSubfolders) {
        if (!actualFrom.includes("item_folder_scope")) {
          const scopeIndex = options.sort === "random" ? "idx_scope_folder_random" : "idx_scope_folder_modified";
          actualFrom = `item_folder_scope scope INDEXED BY ${scopeIndex} JOIN items i ON i.id = scope.item_id`;
          randomColumn = "scope.random_key";
        }
        where.push("scope.folder_id = ?");
        params.push(options.folder);
      } else if (options.sort === "random") {
        if (!actualFrom.includes("item_folders")) {
          actualFrom = "item_folders direct_folder INDEXED BY idx_item_folders_folder_random JOIN items i ON i.id = direct_folder.item_id";
          randomColumn = "direct_folder.random_key";
        }
        where.push("direct_folder.folder_id = ?");
        params.push(options.folder);
      } else {
        joins += " JOIN item_folders direct_folder ON direct_folder.item_id = i.id AND direct_folder.folder_id = ?";
        params.push(options.folder);
      }
    }
    if (options.sharedItemId) {
      where.push("i.id = ?");
      params.push(options.sharedItemId);
    }
    if (search.textTerms.length > 0) {
      if (isTrash) {
        this.appendTrashTextTerms(search.textTerms, where, params, false);
      } else {
        this.appendTextMatches(search.textTerms, where, params);
      }
    }
    this.appendSearchFilters(search, where, params, isTrash);
    if (options.grayscale) {
      where.push("eagle_grayscale_match(i.palettes_json, i.palette) = 1");
    } else if (options.color) {
      where.push(this.colorFilterSql(options.color, options.colorAccuracy));
    }
    const shapeFilter = this.shapeFilterSql(options.shapes, options.customShapeWidth, options.customShapeHeight);
    if (shapeFilter) where.push(shapeFilter);

    if (options.sort === "random") {
      return this.queryRandomItems({
        from: actualFrom,
        joins,
        where,
        params,
        randomColumn,
        limit,
        cursor,
        requestedSeed: options.randomSeed,
      });
    }

    const sortColumn = options.sort === "btime"
      ? "i.btime"
      : options.sort === "name"
        ? "i.name COLLATE NOCASE"
        : options.sort === "size"
          ? "i.size"
          : options.sort === "rating"
            ? "i.star"
            : options.sort === "ext"
              ? "i.ext COLLATE NOCASE"
              : options.folder && options.includeSubfolders ? "scope.modification_time" : "i.modification_time";
    const defaultDirection = options.sort === "oldest" || options.sort === "name" || options.sort === "ext" ? "ASC" : "DESC";
    const direction = options.order === "asc" ? "ASC" : options.order === "desc" ? "DESC" : defaultDirection;
    if (cursor) {
      const comparator = direction === "DESC" ? "<" : ">";
      where.push(`(${sortColumn} ${comparator} ? OR (${sortColumn} = ? AND i.id ${comparator} ?))`);
      params.push(cursor.value, cursor.value, cursor.id);
    }

    const rows = this.db.prepare(`
      SELECT i.id, i.name, i.ext, i.size, i.width, i.height, i.aspect_ratio,
             i.btime, i.modification_time, i.palette, i.star, i.media_type
      FROM ${actualFrom}${joins}
      WHERE ${where.join(" AND ")}
      ORDER BY ${sortColumn} ${direction}, i.id ${direction}
      LIMIT ?
    `).all(...params, limit + 1) as GalleryRow[];

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    const lastCursorValue = last
      ? options.sort === "btime"
        ? last.btime
        : options.sort === "name"
          ? last.name
          : options.sort === "size"
            ? last.size
            : options.sort === "rating"
              ? last.star
              : options.sort === "ext"
                ? last.ext
                : last.modification_time
      : null;
    const nextCursor = hasMore && last && lastCursorValue !== null
      ? encodeCursor({ value: lastCursorValue, id: last.id })
      : null;

    const result = { items: this.hydrateGalleryItems(pageRows), nextCursor };

    // 缓存结果（仅缓存首页小结果集）
    this.queryCache.setQuery(options, result, revision);

    return result;
  }

  getShapeCounts(options: Pick<ItemQuery, "sharedItemId" | "color" | "colorAccuracy" | "folder" | "grayscale" | "imagesOnly" | "includeSubfolders" | "query" | "search" | "trash">): ShapeCounts {
    // 获取当前数据库版本用于缓存
    const revision = this.getLibrarySnapshotRevision();

    // 尝试从缓存获取
    const cached = this.queryCache.getShapeCounts(options, revision);
    if (cached) {
      return cached;
    }

    const params: Array<string | number> = [];
    const isTrash = Boolean(options.trash);
    const where = [isTrash ? "i.is_deleted = 1" : "i.is_deleted = 0", "i.width > 0", "i.height > 0"];
    const search = options.search ?? parseSearchQuery(options.query ?? "");
    let from = "items i";
    let joins = "";

    if (options.imagesOnly) {
      where.push(`i.ext IN (${[...GALLERY_IMAGE_EXTENSIONS, ...(search.textTerms.length ? ["txt"] : [])].map((extension) => `'${extension}'`).join(",")})`);
    }
    if (options.folder) {
      if (options.includeSubfolders) {
        from = "item_folder_scope scope INDEXED BY idx_scope_folder_modified JOIN items i ON i.id = scope.item_id";
        where.push("scope.folder_id = ?");
        params.push(options.folder);
      } else {
        joins += " JOIN item_folders direct_folder ON direct_folder.item_id = i.id AND direct_folder.folder_id = ?";
        params.push(options.folder);
      }
    }
    if (options.sharedItemId) {
      where.push("i.id = ?");
      params.push(options.sharedItemId);
    }
    if (search.textTerms.length > 0) {
      if (isTrash) {
        this.appendTrashTextTerms(search.textTerms, where, params, false);
      } else {
        this.appendTextMatches(search.textTerms, where, params);
      }
    }
    this.appendSearchFilters(search, where, params, isTrash);
    if (options.grayscale) {
      where.push("eagle_grayscale_match(i.palettes_json, i.palette) = 1");
    } else if (options.color) {
      where.push(this.colorFilterSql(options.color, options.colorAccuracy));
    }

    const row = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN i.width > i.height AND i.width * 2 < i.height * 5 THEN 1 ELSE 0 END), 0) AS landscape,
        COALESCE(SUM(CASE WHEN i.height > i.width AND i.height * 2 < i.width * 5 THEN 1 ELSE 0 END), 0) AS portrait,
        COALESCE(SUM(CASE WHEN i.width = i.height THEN 1 ELSE 0 END), 0) AS square,
        COALESCE(SUM(CASE WHEN i.width > i.height AND i.width * 2 >= i.height * 5 THEN 1 ELSE 0 END), 0) AS panoramic_landscape,
        COALESCE(SUM(CASE WHEN i.height > i.width AND i.height * 2 >= i.width * 5 THEN 1 ELSE 0 END), 0) AS panoramic_portrait,
        COALESCE(SUM(CASE WHEN i.width * 3 = i.height * 4 THEN 1 ELSE 0 END), 0) AS ratio_4_3,
        COALESCE(SUM(CASE WHEN i.width * 4 = i.height * 3 THEN 1 ELSE 0 END), 0) AS ratio_3_4,
        COALESCE(SUM(CASE WHEN i.width * 9 = i.height * 16 THEN 1 ELSE 0 END), 0) AS ratio_16_9,
        COALESCE(SUM(CASE WHEN i.width * 16 = i.height * 9 THEN 1 ELSE 0 END), 0) AS ratio_9_16
      FROM ${from}${joins}
      WHERE ${where.join(" AND ")}
    `).get(...params) as {
      landscape: number;
      portrait: number;
      square: number;
      panoramic_landscape: number;
      panoramic_portrait: number;
      ratio_4_3: number;
      ratio_3_4: number;
      ratio_16_9: number;
      ratio_9_16: number;
    };

    const counts = {
      landscape: row.landscape,
      portrait: row.portrait,
      square: row.square,
      "panoramic-landscape": row.panoramic_landscape,
      "panoramic-portrait": row.panoramic_portrait,
      "4:3": row.ratio_4_3,
      "3:4": row.ratio_3_4,
      "16:9": row.ratio_16_9,
      "9:16": row.ratio_9_16,
    };

    // 缓存结果
    this.queryCache.setShapeCounts(options, counts, revision);

    return counts;
  }

  getSearchSuggestionValues(
    field: SearchField,
    prefix: string,
    options: Pick<ItemQuery, "folder" | "imagesOnly" | "includeSubfolders" | "query" | "search" | "trash">,
    limit = 12,
  ): SearchSuggestionValue[] {
    const params: Array<string | number> = [];
    const isTrash = Boolean(options.trash);
    const where = [isTrash ? "i.is_deleted = 1" : "i.is_deleted = 0"];
    const search = options.search ?? parseSearchQuery(options.query ?? "");
    let from = "items i";
    let joins = "";
    if (options.imagesOnly) where.push(`i.ext IN (${[...GALLERY_IMAGE_EXTENSIONS, ...(search.textTerms.length ? ["txt"] : [])].map((extension) => `'${extension}'`).join(",")})`);
    if (options.folder) {
      if (options.includeSubfolders) {
        from = "item_folder_scope scope JOIN items i ON i.id = scope.item_id";
        where.push("scope.folder_id = ?");
        params.push(options.folder);
      } else {
        joins += " JOIN item_folders direct_folder ON direct_folder.item_id = i.id AND direct_folder.folder_id = ?";
        params.push(options.folder);
      }
    }
    if (search.textTerms.length > 0) {
      if (isTrash) {
        this.appendTrashTextTerms(search.textTerms, where, params, false);
      } else {
        this.appendTextMatches(search.textTerms, where, params);
      }
    }
    this.appendSearchFilters(search, where, params, isTrash);
    const take = Math.min(30, Math.max(1, limit));
    const normalizedPrefix = prefix.normalize("NFKC").trim().toLocaleLowerCase();
    const labels: Record<string, string> = {
      image: "图片", animation: "动图", video: "视频", document: "PDF / 文档",
      design: "设计文件", font: "字体", archive: "压缩包", other: "其他",
    };

    if (field === "type") {
      const rows = this.db.prepare(`
        SELECT i.media_type AS value, COUNT(*) AS count
        FROM ${from}${joins} WHERE ${where.join(" AND ")}
        GROUP BY i.media_type ORDER BY count DESC, value ASC LIMIT ?
      `).all(...params, take) as Array<{ value: string; count: number }>;
      return rows.map((row) => ({ value: row.value, label: labels[row.value] ?? row.value, count: row.count }));
    }
    if (field === "ext" || field === "domain") {
      const column = field === "ext" ? "i.ext" : "i.source_domain";
      where.push(`${column} <> ''`);
      if (normalizedPrefix) {
        where.push(`${column} LIKE ?`);
        params.push(`${normalizedPrefix}%`);
      }
      const rows = this.db.prepare(`
        SELECT ${column} AS value, COUNT(*) AS count
        FROM ${from}${joins} WHERE ${where.join(" AND ")}
        GROUP BY ${column} ORDER BY count DESC, value ASC LIMIT ?
      `).all(...params, take) as Array<{ value: string; count: number }>;
      return rows.map((row) => ({ value: row.value, label: row.value, count: row.count }));
    }
    if (field === "tag" || field === "tag-all") {
      joins += " JOIN item_tags suggestion_tag ON suggestion_tag.item_id = i.id";
      if (normalizedPrefix) {
        where.push("suggestion_tag.tag_normalized LIKE ?");
        params.push(`${normalizedPrefix}%`);
      }
      const rows = this.db.prepare(`
        SELECT suggestion_tag.tag_normalized AS value, MIN(suggestion_tag.tag) AS label, COUNT(*) AS count
        FROM ${from}${joins} WHERE ${where.join(" AND ")}
        GROUP BY suggestion_tag.tag_normalized ORDER BY count DESC, value ASC LIMIT ?
      `).all(...params, take) as Array<{ value: string; label: string; count: number }>;
      return rows;
    }
    if (field === "starred") {
      const rows = this.db.prepare(`
        SELECT CASE WHEN i.star > 0 THEN 1 ELSE 0 END AS value, COUNT(*) AS count FROM ${from}${joins}
        WHERE ${where.join(" AND ")} GROUP BY CASE WHEN i.star > 0 THEN 1 ELSE 0 END ORDER BY value DESC
      `).all(...params) as Array<{ value: number; count: number }>;
      return rows.map((row) => ({ value: row.value ? "true" : "false", label: row.value ? "是" : "否", count: row.count }));
    }
    if (field === "has" || field === "missing") {
      const candidates = ["tag", "note", "source", "folder", "dimensions", "thumbnail"];
      const display: Record<string, string> = { tag: "标签", note: "备注", source: "来源", folder: "文件夹", dimensions: "尺寸", thumbnail: "缩略图" };
      return candidates.filter((value) => !normalizedPrefix || value.startsWith(normalizedPrefix) || display[value].includes(prefix)).map((value) => {
        const sql = this.presenceSql(value);
        const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${from}${joins} WHERE ${where.join(" AND ")} AND ${field === "missing" ? `NOT (${sql})` : sql}`)
          .get(...params) as { count: number };
        return { value, label: display[value], count: row.count };
      }).sort((left, right) => right.count - left.count).slice(0, take);
    }
    return [];
  }

  private shapeFilterSql(shapes: ShapeFilterKey[] | undefined, customWidth: number | undefined, customHeight: number | undefined): string | null {
    if (!shapes?.length) return null;
    const clauses: string[] = [];
    for (const shape of new Set(shapes)) {
      if (shape === "landscape") clauses.push("i.width > i.height");
      else if (shape === "portrait") clauses.push("i.height > i.width");
      else if (shape === "square") clauses.push("i.width = i.height");
      else if (shape === "panoramic-landscape") clauses.push("i.width > i.height AND i.width * 2 >= i.height * 5");
      else if (shape === "panoramic-portrait") clauses.push("i.height > i.width AND i.height * 2 >= i.width * 5");
      else if (shape === "4:3") clauses.push("i.width * 3 = i.height * 4");
      else if (shape === "3:4") clauses.push("i.width * 4 = i.height * 3");
      else if (shape === "16:9") clauses.push("i.width * 9 = i.height * 16");
      else if (shape === "9:16") clauses.push("i.width * 16 = i.height * 9");
      else if (
        shape === "custom" &&
        Number.isInteger(customWidth) && Number.isInteger(customHeight) &&
        customWidth !== undefined && customHeight !== undefined &&
        customWidth > 0 && customHeight > 0 && customWidth <= 100_000 && customHeight <= 100_000
      ) {
        clauses.push(`i.width * ${customHeight} = i.height * ${customWidth}`);
      }
    }
    return clauses.length > 0 ? `(i.width > 0 AND i.height > 0 AND (${clauses.map((clause) => `(${clause})`).join(" OR ")}))` : null;
  }

  private colorFilterSql(color: readonly [number, number, number], requestedAccuracy: number | undefined): string {
    const accuracy = Math.min(40, Math.max(5, Number.isFinite(requestedAccuracy) ? Math.round(requestedAccuracy ?? 20) : 20));
    const [targetL, targetA, targetB] = rgbToLab(color);
    const [whiteL, whiteA, whiteB] = rgbToLab([255, 255, 255]);
    const targetRgb = (color[0] << 16) | (color[1] << 8) | color[2];
    const maximumD76Squared = (accuracy + 50) ** 2;
    const number = (value: number): string => Number(value.toFixed(8)).toString();
    const distanceSquared = (prefix: "palette0" | "palette1"): string => `(
      (i.${prefix}_l - ${number(targetL)}) * (i.${prefix}_l - ${number(targetL)}) +
      (i.${prefix}_a - ${number(targetA)}) * (i.${prefix}_a - ${number(targetA)}) +
      (i.${prefix}_b - ${number(targetB)}) * (i.${prefix}_b - ${number(targetB)})
    )`;
    const delta = (prefix: "palette0" | "palette1"): string => `delta_e_2000(
      i.${prefix}_l, i.${prefix}_a, i.${prefix}_b,
      ${number(targetL)}, ${number(targetA)}, ${number(targetB)}
    )`;
    const primaryMatch = `(${distanceSquared("palette0")} < ${maximumD76Squared} AND ${delta("palette0")} < ${accuracy})`;
    const secondaryMatch = `(${distanceSquared("palette1")} < ${maximumD76Squared} AND ${delta("palette1")} < ${accuracy})`;
    const primaryWhite = `delta_e_2000(
      i.palette0_l, i.palette0_a, i.palette0_b,
      ${number(whiteL)}, ${number(whiteA)}, ${number(whiteB)}
    ) < 5`;
    return `(
      (
        i.palette0_l IS NOT NULL AND i.palette0_ratio >= 25 AND (
          i.palette0_rgb = ${targetRgb} OR i.palette1_rgb = ${targetRgb} OR
          (i.palette0_ratio > 33 AND ${primaryMatch}) OR
          (i.palette0_ratio > 50 AND i.palette1_ratio > 8 AND ${primaryWhite} AND ${secondaryMatch}) OR
          (i.palette1_ratio > 33 AND ${secondaryMatch})
        )
      ) OR (
        i.palette0_l IS NULL AND eagle_color_match(
          i.palettes_json, i.palette, ${color[0]}, ${color[1]}, ${color[2]}, ${accuracy}
        ) = 1
      )
    )`;
  }

  private queryRandomItems(options: {
    from: string;
    joins: string;
    where: string[];
    params: Array<string | number>;
    randomColumn: string;
    limit: number;
    cursor: ReturnType<typeof decodeCursor>;
    requestedSeed?: number;
  }): ItemPage {
    type RandomRow = GalleryRow & { cursor_phase: 0 | 1; result_random_key: number };
    const seed = Math.min(0x7fffffff, Math.max(0, Math.trunc(options.cursor?.seed ?? options.requestedSeed ?? Date.now() % 0x7fffffff)));
    const startPhase = options.cursor?.phase ?? 0;

    const fetchPhase = (phase: 0 | 1, take: number, useCursor: boolean): RandomRow[] => {
      const where = [...options.where];
      const params = [...options.params];
      where.push(`${options.randomColumn} ${phase === 0 ? ">=" : "<"} ?`);
      params.push(seed);
      if (useCursor && options.cursor) {
        where.push(`(${options.randomColumn} > ? OR (${options.randomColumn} = ? AND i.id > ?))`);
        params.push(options.cursor.value, options.cursor.value, options.cursor.id);
      }
      return this.db.prepare(`
        SELECT i.id, i.name, i.ext, i.size, i.width, i.height, i.aspect_ratio,
               i.btime, i.modification_time, i.palette, i.star, i.media_type, ${options.randomColumn} AS result_random_key,
               ${phase} AS cursor_phase
        FROM ${options.from}${options.joins}
        WHERE ${where.join(" AND ")}
        ORDER BY ${options.randomColumn} ASC, i.id ASC
        LIMIT ?
      `).all(...params, take) as RandomRow[];
    };

    const wanted = options.limit + 1;
    let rows = fetchPhase(startPhase, wanted, Boolean(options.cursor));
    if (startPhase === 0 && rows.length < wanted) {
      rows = [...rows, ...fetchPhase(1, wanted - rows.length, false)];
    }
    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const last = pageRows.at(-1);
    return {
      items: this.hydrateGalleryItems(pageRows),
      nextCursor: hasMore && last
        ? encodeCursor({ value: last.result_random_key, id: last.id, phase: last.cursor_phase, seed })
        : null,
    };
  }

  private hasSearchFilters(search: SearchExpression): boolean {
    return search.textTerms.length > 0 || search.textExclusions.length > 0 || search.clauses.length > 0 || search.exclusions.length > 0;
  }

  private appendTrashTextTerms(terms: string[], where: string[], params: Array<string | number>, excluded: boolean): void {
    for (const term of terms) {
      const pattern = `%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
      const clause = "(i.name LIKE ? ESCAPE '\\' OR i.tags_json LIKE ? ESCAPE '\\' OR i.annotation LIKE ? ESCAPE '\\')";
      where.push(excluded ? `NOT ${clause}` : clause);
      params.push(pattern, pattern, pattern);
    }
  }

  private appendSearchFilters(search: SearchExpression, where: string[], params: Array<string | number>, isTrash = false): void {
    const appendGroups = (clauses: SearchClause[], excluded: boolean): void => {
      const groups = new Map<SearchField, SearchClause[]>();
      for (const clause of clauses) groups.set(clause.field, [...(groups.get(clause.field) ?? []), clause]);
      for (const group of groups.values()) {
        const alternatives = group.map((clause) => this.searchClauseSql(clause, params));
        const sql = alternatives.length === 1 ? alternatives[0] : `(${alternatives.join(" OR ")})`;
        where.push(excluded ? `NOT (${sql})` : sql);
      }
    };
    appendGroups(search.clauses, false);
    appendGroups(search.exclusions, true);
    if (search.textExclusions.length > 0) {
      if (isTrash) {
        this.appendTrashTextTerms(search.textExclusions, where, params, true);
      } else {
        where.push("i.id NOT IN (SELECT id FROM items_fts WHERE items_fts MATCH ?)");
        params.push(this.toFtsQuery(search.textExclusions, "OR"));
      }
    }
  }

  private searchClauseSql(clause: SearchClause, params: Array<string | number>): string {
    const placeholders = (values: SearchClause["values"]): string => {
      params.push(...values.map((value) => typeof value === "boolean" ? (value ? 1 : 0) : value));
      return values.map(() => "?").join(",");
    };
    switch (clause.field) {
      case "type": {
        if (clause.values.includes("all")) return "1 = 1";
        return `i.media_type IN (${placeholders(clause.values)})`;
      }
      case "ext":
        return `i.ext IN (${placeholders(clause.values)})`;
      case "tag":
        return `EXISTS (SELECT 1 FROM item_tags search_tag WHERE search_tag.item_id = i.id AND search_tag.tag_normalized IN (${placeholders(clause.values)}))`;
      case "tag-all":
        return clause.values.map((value) => {
          params.push(String(value));
          return "EXISTS (SELECT 1 FROM item_tags search_tag_all WHERE search_tag_all.item_id = i.id AND search_tag_all.tag_normalized = ?)";
        }).join(" AND ");
      case "size":
      case "width":
      case "height":
      case "created":
      case "modified":
      case "updated": {
        const columns: Record<typeof clause.field, string> = {
          size: "i.size",
          width: "i.width",
          height: "i.height",
          created: "i.btime",
          modified: "i.mtime",
          updated: "i.modification_time",
        };
        const column = columns[clause.field];
        if (clause.operator === "range") {
          params.push(Number(clause.values[0]), Number(clause.values[1]));
          return `${column} BETWEEN ? AND ?`;
        }
        const operators = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
        params.push(Number(clause.values[0]));
        return `${column} ${operators[clause.operator]} ?`;
      }
      case "domain": {
        return `(${clause.values.map((value) => {
          const domain = String(value);
          params.push(domain, `%.${domain.replaceAll("%", "\\%").replaceAll("_", "\\_")}`);
          return "(i.source_domain = ? OR i.source_domain LIKE ? ESCAPE '\\')";
        }).join(" OR ")})`;
      }
      case "starred": {
        const wantsStarred = clause.values.some((value) => Boolean(value));
        const wantsUnstarred = clause.values.some((value) => !value);
        if (wantsStarred && wantsUnstarred) return "1 = 1";
        return wantsStarred ? "i.star > 0" : "i.star = 0";
      }
      case "has":
      case "missing": {
        const alternatives = clause.values.map((value) => this.presenceSql(String(value)));
        const present = alternatives.length === 1 ? alternatives[0] : `(${alternatives.join(" OR ")})`;
        return clause.field === "missing" ? `NOT (${present})` : present;
      }
    }
  }

  private presenceSql(value: string): string {
    switch (value) {
      case "tag": return "EXISTS (SELECT 1 FROM item_tags presence_tag WHERE presence_tag.item_id = i.id)";
      case "note": return "i.annotation <> ''";
      case "source": return "i.source_url <> ''";
      case "folder": return "EXISTS (SELECT 1 FROM item_folders presence_folder WHERE presence_folder.item_id = i.id)";
      case "dimensions": return "i.width > 0 AND i.height > 0";
      case "thumbnail": return "i.has_thumbnail = 1";
      default: return "0 = 1";
    }
  }

  private toFtsQuery(input: string | string[], joiner: "AND" | "OR" = "AND"): string {
    const tokens = (Array.isArray(input) ? input : input.trim().split(/\s+/))
      .map((token) => token.replace(/["*:^(){}]/g, "").replaceAll("[", "").replaceAll("]", ""))
      .filter(Boolean);
    return tokens.map((token) => `"${token}"*`).join(` ${joiner} `) || '""';
  }

  private randomKey(id: string): number {
    let hash = 0x811c9dc5;
    for (let index = 0; index < id.length; index += 1) {
      hash ^= id.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 1) || 1;
  }

  private parseStringArray(raw: string): string[] {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
    } catch {
      return [];
    }
  }

  private rowToItem(row: ItemRow): StoredItem {
    return {
      id: row.id,
      name: row.name,
      ext: row.ext,
      size: row.size,
      width: row.width,
      height: row.height,
      aspectRatio: row.aspect_ratio,
      btime: row.btime,
      mtime: row.mtime,
      modificationTime: row.modification_time,
      isDeleted: Boolean(row.is_deleted),
      tags: this.parseStringArray(row.tags_json),
      folders: this.parseStringArray(row.folders_json),
      annotation: row.annotation,
      sourceUrl: row.source_url,
      provenance: decodeProvenance(row.provenance_json),
      palette: row.palette,
      thumbnailPath: row.thumbnail_path,
      originalPath: row.original_path,
      star: row.star > 0,
      rating: Math.max(0, Math.min(5, Math.round(Number(row.star) || 0))),
      sourceDomain: row.source_domain,
      mediaType: row.media_type,
      hasThumbnail: Boolean(row.has_thumbnail),
      previewCapability: previewCapabilityFor(row.ext),
    };
  }

  private hydrateGalleryItems(rows: GalleryRow[]): GalleryStoredItem[] {
    if (rows.length === 0) return [];
    const placeholders = rows.map(() => "?").join(",");
    const annRows = this.db.prepare(`
      SELECT item_id, COUNT(*) AS total
      FROM item_region_annotations
      WHERE item_id IN (${placeholders})
      GROUP BY item_id
    `).all(...rows.map((row) => row.id)) as Array<{ item_id: string; total: number }>;
    const annCounts = new Map<string, number>();
    for (const entry of annRows) annCounts.set(entry.item_id, Number(entry.total) || 0);
    const liked=new Set(this.db.prepare(`SELECT item_id FROM item_tags WHERE tag_normalized='收藏' AND item_id IN (${placeholders})`).pluck().all(...rows.map(row=>row.id)));
    return rows.map(row=>({...this.rowToGalleryItem(row,annCounts.get(row.id)??0),favorite:liked.has(row.id)}));
  }

  private rowToGalleryItem(row: GalleryRow, annotationCount = 0): GalleryStoredItem {
    return {
      id: row.id,
      name: row.name,
      ext: row.ext,
      size: row.size,
      width: row.width,
      height: row.height,
      aspectRatio: row.aspect_ratio,
      btime: row.btime,
      annotationCount,
      modificationTime: row.modification_time,
      palette: row.palette,
      star: row.star > 0,
      rating: Math.max(0, Math.min(5, Math.round(Number(row.star) || 0))),
      mediaType: row.media_type,
      previewCapability: previewCapabilityFor(row.ext),
    };
  }

  private rowToShare(row: Record<string, unknown>): StoredShare {
    return {
      id: String(row.id),
      name: String(row.name),
      targetKind: row.target_kind === "file" ? "file" : "folder",
      rootFolderId: String(row.root_folder_id),
      rootFolderPath: typeof row.root_folder_path === "string" ? row.root_folder_path : null,
      tokenHash: String(row.token_hash),
      passwordHash: typeof row.password_hash === "string" ? row.password_hash : null,
      passwordSalt: typeof row.password_salt === "string" ? row.password_salt : null,
      allowOriginalDownload: Number(row.allow_original_download) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
      sessionVersion: Number(row.session_version),
      lastAccessedAt: row.last_accessed_at === null || row.last_accessed_at === undefined ? null : Number(row.last_accessed_at),
      accessCount: Number(row.access_count),
    };
  }

  // ── Region Annotations ─────────────────────────────────────────

  listRegionAnnotations(itemId: string): StoredRegionAnnotation[] {
    const rows = this.db.prepare(`
      SELECT id, item_id, x, y, width, height, note, color, created_at, updated_at
      FROM item_region_annotations
      WHERE item_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(itemId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToRegionAnnotation(row));
  }

  createRegionAnnotation(input: {
    itemId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    note: string;
    color: string;
  }): StoredRegionAnnotation | null {
    if (!this.getItem(input.itemId)) return null;
    if (this.countRegionAnnotations(input.itemId) >= 200) {
      throw Object.assign(new Error("单张素材最多添加 200 条区域批注"), { statusCode: 400 });
    }
    const now = Date.now();
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO item_region_annotations (id, item_id, x, y, width, height, note, color, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.itemId, input.x, input.y, input.width, input.height, input.note, input.color, now, now);
    this.queryCache.invalidateAll();
    return {
      id,
      itemId: input.itemId,
      x: input.x,
      y: input.y,
      width: input.width,
      height: input.height,
      note: input.note,
      color: input.color,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateRegionAnnotation(
    itemId: string,
    annotationId: string,
    patch: Partial<{ x: number; y: number; width: number; height: number; note: string; color: string }>,
  ): StoredRegionAnnotation | null {
    const existing = this.db.prepare(`
      SELECT id, item_id, x, y, width, height, note, color, created_at, updated_at
      FROM item_region_annotations
      WHERE id = ? AND item_id = ?
    `).get(annotationId, itemId) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const current = this.rowToRegionAnnotation(existing);
    const nextX = Math.max(0, Math.min(1, patch.x ?? current.x));
    const nextY = Math.max(0, Math.min(1, patch.y ?? current.y));
    const rawWidth = Math.max(0, Math.min(1, patch.width ?? current.width));
    const rawHeight = Math.max(0, Math.min(1, patch.height ?? current.height));
    const updated: StoredRegionAnnotation = {
      ...current,
      x: nextX,
      y: nextY,
      width: Math.min(rawWidth, 1 - nextX),
      height: Math.min(rawHeight, 1 - nextY),
      note: patch.note ?? current.note,
      color: patch.color ?? current.color,
      updatedAt: Date.now(),
    };
    this.db.prepare(`
      UPDATE item_region_annotations
      SET x = ?, y = ?, width = ?, height = ?, note = ?, color = ?, updated_at = ?
      WHERE id = ? AND item_id = ?
    `).run(updated.x, updated.y, updated.width, updated.height, updated.note, updated.color, updated.updatedAt, annotationId, itemId);
    return updated;
  }

  countRegionAnnotations(itemId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) as total FROM item_region_annotations WHERE item_id = ?").get(itemId) as { total: number };
    return Number(row?.total ?? 0);
  }

  deleteRegionAnnotation(itemId: string, annotationId: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM item_region_annotations WHERE id = ? AND item_id = ?
    `).run(annotationId, itemId);
    if (result.changes > 0) this.queryCache.invalidateAll();
    return result.changes > 0;
  }

  private rowToRegionAnnotation(row: Record<string, unknown>): StoredRegionAnnotation {
    return {
      id: String(row.id),
      itemId: String(row.item_id),
      x: Number(row.x),
      y: Number(row.y),
      width: Number(row.width),
      height: Number(row.height),
      note: String(row.note ?? ""),
      color: String(row.color ?? "#6ee7b7"),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Timeline Bookmarks (Video / GIF / Audio) ───────────────────

  listTimelineBookmarks(itemId: string): StoredTimelineBookmark[] {
    const rows = this.db.prepare(`
      SELECT id, item_id, time_sec, frame_index, note, color, created_at, updated_at
      FROM item_timeline_bookmarks
      WHERE item_id = ?
      ORDER BY time_sec ASC, created_at ASC, id ASC
    `).all(itemId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToTimelineBookmark(row));
  }

  countTimelineBookmarks(itemId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) as total FROM item_timeline_bookmarks WHERE item_id = ?").get(itemId) as { total: number };
    return Number(row?.total ?? 0);
  }

  createTimelineBookmark(input: {
    itemId: string;
    timeSec: number;
    frameIndex: number | null;
    note: string;
    color: string;
  }): StoredTimelineBookmark {
    const now = Date.now();
    const id = randomUUID();
    const timeSec = Math.max(0, Number.isFinite(input.timeSec) ? input.timeSec : 0);
    const frameIndex = input.frameIndex !== null && Number.isFinite(input.frameIndex)
      ? Math.max(0, Math.trunc(input.frameIndex))
      : null;
    this.db.prepare(`
      INSERT INTO item_timeline_bookmarks (id, item_id, time_sec, frame_index, note, color, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.itemId, timeSec, frameIndex, input.note, input.color, now, now);
    return {
      id,
      itemId: input.itemId,
      timeSec,
      frameIndex,
      note: input.note,
      color: input.color,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateTimelineBookmark(
    itemId: string,
    bookmarkId: string,
    patch: Partial<{ timeSec: number; frameIndex: number | null; note: string; color: string }>,
  ): StoredTimelineBookmark | null {
    const existing = this.db.prepare(`
      SELECT id, item_id, time_sec, frame_index, note, color, created_at, updated_at
      FROM item_timeline_bookmarks
      WHERE id = ? AND item_id = ?
    `).get(bookmarkId, itemId) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const current = this.rowToTimelineBookmark(existing);
    const nextTimeSec = patch.timeSec !== undefined
      ? Math.max(0, Number.isFinite(patch.timeSec) ? patch.timeSec : current.timeSec)
      : current.timeSec;
    const nextFrameIndex = patch.frameIndex !== undefined
      ? (patch.frameIndex === null ? null : Math.max(0, Math.trunc(patch.frameIndex)))
      : current.frameIndex;
    const updated: StoredTimelineBookmark = {
      ...current,
      timeSec: nextTimeSec,
      frameIndex: nextFrameIndex,
      note: patch.note ?? current.note,
      color: patch.color ?? current.color,
      updatedAt: Date.now(),
    };
    this.db.prepare(`
      UPDATE item_timeline_bookmarks
      SET time_sec = ?, frame_index = ?, note = ?, color = ?, updated_at = ?
      WHERE id = ? AND item_id = ?
    `).run(updated.timeSec, updated.frameIndex, updated.note, updated.color, updated.updatedAt, bookmarkId, itemId);
    return updated;
  }

  deleteTimelineBookmark(itemId: string, bookmarkId: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM item_timeline_bookmarks WHERE id = ? AND item_id = ?
    `).run(bookmarkId, itemId);
    return result.changes > 0;
  }

  private rowToTimelineBookmark(row: Record<string, unknown>): StoredTimelineBookmark {
    return {
      id: String(row.id),
      itemId: String(row.item_id),
      timeSec: Number(row.time_sec),
      frameIndex: row.frame_index === null || row.frame_index === undefined ? null : Number(row.frame_index),
      note: String(row.note ?? ""),
      color: String(row.color ?? "#6ee7b7"),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * 获取缓存统计信息
   */
  getCacheStats() {
    return this.queryCache.getStats();
  }

  /**
   * 使缓存失效
   */
  invalidateCache(): void {
    this.queryCache.invalidateAll();
  }

  /**
   * 优化数据库（在空闲时段执行）
   */
  async optimize(): Promise<void> {
    try {
      // 更新统计信息以改善查询计划
      this.db.prepare("ANALYZE").run();

      // 优化数据库
      this.db.prepare("PRAGMA optimize").run();

      // WAL 检查点
      this.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").run();
    } catch (error) {
      console.error("Database optimization failed:", error);
    }
  }

  /**
   * 预加载热数据到缓存
   */
  async warmupCache(): Promise<void> {
    try {
      this.queryItems({
        limit: 100,
        sort: "newest",
        includeSubfolders: true,
        imagesOnly: false,
      });

      // 预加载文件夹树
      this.getFolderTree();
    } catch (error) {
      console.error("Cache warmup failed:", error);
    }
  }
}
