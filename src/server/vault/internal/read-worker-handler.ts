import type Database from "better-sqlite3";

// Keep zero static local runtime imports here because read-worker-process.ts loads
// sibling worker modules dynamically under Node `--import tsx` in tests.
const SHAPE_CONDITIONS = {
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

export interface ReadWorkerMessage {
  id: number;
  op: string;
  payload?: unknown;
  skipIndex?: boolean;
}

export interface ReadWorkerDeps {
  indexedRead: typeof import("./query-index.js").indexedRead;
  refreshIndex: typeof import("./query-index.js").refreshIndex;
  releaseQueryIndex: typeof import("./query-index.js").releaseQueryIndex;
  folderSql: typeof import("./query-index.js").folderSql;
  listCreators: typeof import("./creators.js").listCreators;
  listCreatorsSummary: typeof import("./creators.js").listCreatorsSummary;
  creatorSortStats: typeof import("./creators.js").creatorSortStats;
  computeCreatorUsage: typeof import("./creators.js").computeCreatorUsage;
  creatorPreviews: typeof import("./creators.js").creatorPreviews;
  findKnownSyncItems: typeof import("./creator-sync.js").findKnownSyncItems;
  taskActivity: typeof import("./creator-tasks.js").taskActivity;
  creatorDetail: typeof import("./creators.js").creatorDetail;
  readCreatorAvatarBlobBytesFromDb: typeof import("./creators.js").readCreatorAvatarBlobBytesFromDb;
  resolveCreatorAvatarFromDb: typeof import("./creators.js").resolveCreatorAvatarFromDb;
  parseSocialAvatarUrl: typeof import("../../avatar-sites.js").parseSocialAvatarUrl;
  resolveMediaAccess: typeof import("./media-access.js").resolveMediaAccess;
  scanAnchor: typeof import("../../similarity-anchor.js").scanAnchor;
  classifyMediaType: typeof import("../../media-types.js").classifyMediaType;
}

export interface ReadWorkerHandlerOptions {
  allowTestSql?: boolean;
  tempDir?: string;
}


function normalizeSearchText(input: string): string {
  return input.normalize("NFKC").toLowerCase();
}

function countCodePoints(input: string): number {
  return Array.from(input).length;
}

function escapeLike(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

const PHASH_BLOB_SCAN_BUDGET = 1024;
const PHASH_BLOB_SUBCHUNK_MAX = 512;

function encodePhashCursor(phashVersion: number, blobId: number): string {
  return `blob:${phashVersion}:${blobId}`;
}

function decodePhashCursor(raw: string | null): { version: number; blobId: number } | null {
  if (!raw) return null;
  const match = /^blob:(\d+):(\d+)$/.exec(raw);
  if (!match) return null;
  const version = Number(match[1]);
  const blobId = Number(match[2]);
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(blobId)) return null;
  return { version, blobId };
}

function buildFts5TrigramPhrase(normalizedTerm: string): string {
  return `"${normalizedTerm.replace(/"/g, '""')}"`;
}

interface SearchPayload extends Pick<import("./read-pool.js").VaultSearchQuery, "folderRootUid" | "assetUid" | "creatorIds" | "creatorScope" | "creatorGroup" | "shapes" | "customRatio" | "grouped" | "workId"> {
  terms?: string[];
  excludedTerms?: string[];
  folderUid?: string;
  includeSubfolders?: boolean;
  tag?: string;
  ext?: string;
  mediaType?: string;
  minStar?: number;
  maxStar?: number;
  isDeleted?: boolean;
  updatedAfter?: number;
  updatedBefore?: number;
  sort?: "updated" | "btime" | "published" | "name" | "size" | "rating" | "ext" | "random";
  sortOrder?: "asc" | "desc";
  randomSeed?: number;
  cursor?: { sortValue: string | number; rowidPk: number; segment?: 0 | 1 } | null;
  limit?: number;
  colorFilter?: {
    expectedColorRevision: number;
    matchedBlobIds: Int32Array | null;
    wideHit: boolean;
    colorCacheKey?: string;
  } | null;
}

interface FolderNodeRow {
  id: number;
  uid: string;
  name: string;
  parent_id: number | null;
  depth: number;
  order_index: number;
  full_path: string;
  cover_asset_uid: string | null;
  cover_item_uid: string | null;
  direct_count: number;
  updated_at: number;
}

type CatalogCursorPayload =
  | { mode: "rowid"; rowidPk: number }
  | { mode: "mod"; modificationTime: number; rowidPk: number };

interface CatalogPagePayload {
  scope?: "all" | "live" | "deleted";
  folderIds?: string[];
  includeFolders?: boolean;
  includeTags?: boolean;
  similarityImages?: boolean;
  cursor?: CatalogCursorPayload | null;
  limit?: number;
}

function appendFolderScope(
  whereClauses: string[],
  params: unknown[],
  assetAlias: string,
  folderUid: string | undefined,
  includeSubfolders: boolean | undefined,
): void {
  if (!folderUid) return;

  if (includeSubfolders) {
    whereClauses.push(`${assetAlias}.rowid_pk IN (
      WITH RECURSIVE sub(id) AS MATERIALIZED (
        SELECT id FROM folders WHERE uid = ?
        UNION ALL
        SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
      )
      SELECT af.asset_id FROM sub CROSS JOIN asset_folders af WHERE af.folder_id = sub.id
    )`);
  } else {
    whereClauses.push(`${assetAlias}.rowid_pk IN (
      SELECT af.asset_id FROM asset_folders af WHERE af.folder_id = (SELECT id FROM folders WHERE uid = ?)
    )`);
  }
  params.push(folderUid);
}

interface DbCaps {
  indexes: Set<string>;
  tables: Set<string>;
  hasPublishedAt: boolean;
  hasTagUsage: boolean;
  hasShapeCountsTable: boolean;
  hasLibraryStats: boolean;
}

const dbCapsCache = new WeakMap<Database.Database, { schemaVersion: number; caps: DbCaps }>();

function getDbCaps(db: Database.Database): DbCaps {
  const schemaVersion = Number(db.pragma("schema_version", { simple: true }) ?? 0);
  const cached = dbCapsCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) return cached.caps;

  const indexes = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all() as string[],
  );
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[],
  );
  const hasPublishedAt = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('assets') WHERE name = 'published_at'").get(),
  );
  const caps: DbCaps = {
    indexes,
    tables,
    hasPublishedAt,
    hasTagUsage: tables.has("tag_usage"),
    hasShapeCountsTable: tables.has("shape_counts"),
    hasLibraryStats: tables.has("library_stats"),
  };
  dbCapsCache.set(db, { schemaVersion, caps });
  return caps;
}

const POPULAR_TAG_THRESHOLD = 20_000;
const EXT_PROBE_LIMIT = 5_000;
const RANDOM_UNREAD_PROBE_LIMIT = 1_024;

function isTagUsageReady(db: Database.Database, caps: DbCaps): boolean {
  if (!caps.hasTagUsage) return false;
  if (!caps.hasLibraryStats) return true;
  return Number(db.prepare("SELECT tags_ready FROM library_stats WHERE id = 1").pluck().get() ?? 0) === 1;
}

function emptyShapeCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(SHAPE_CONDITIONS)) out[key] = 0;
  return out;
}

function buildTermMatchSubquery(
  rawTerm: string,
  isDeleted: number,
  params: unknown[],
  idxAtTag: string,
  idxLiveName: string,
): string {
  const norm = normalizeSearchText(rawTerm.trim());
  const cpLen = countCodePoints(norm);
  const likePat = `%${escapeLike(norm)}%`;

  if (cpLen >= 3) {
    const ftsPhrase = buildFts5TrigramPhrase(norm);
    params.push(ftsPhrase, likePat, norm);
    return `(
      SELECT assets_fts.rowid AS rowid_pk FROM assets_fts
      WHERE assets_fts MATCH ?
      UNION
      SELECT atg.asset_id AS rowid_pk FROM tags tg
      CROSS JOIN asset_tags atg ${idxAtTag} ON atg.tag_id = tg.id
      WHERE tg.name_norm LIKE ? ESCAPE '\\'
      UNION
      SELECT asset_rowid AS rowid_pk FROM note_bodies WHERE instr(body, ?) > 0
    )`;
  }

  // 1-2 codepoints: tag-first LIKE UNION idx_assets_live_name instr() UNION asset_annotations UNION note_bodies
  params.push(likePat, isDeleted, norm, norm, norm);
  return `(
    SELECT atg.asset_id AS rowid_pk FROM tags tg
    CROSS JOIN asset_tags atg ${idxAtTag} ON atg.tag_id = tg.id
    WHERE tg.name_norm LIKE ? ESCAPE '\\'
    UNION
    SELECT a_nm.rowid_pk AS rowid_pk FROM assets a_nm ${idxLiveName}
    WHERE a_nm.is_deleted = ? AND instr(a_nm.name_norm, ?) > 0
    UNION
    SELECT aa.asset_rowid AS rowid_pk FROM asset_annotations aa
    WHERE instr(aa.annotation_norm, ?) > 0
    UNION
    SELECT asset_rowid AS rowid_pk FROM note_bodies WHERE instr(body, ?) > 0
  )`;
}

function appendAssetScope(
  whereClauses: string[],
  params: unknown[],
  payload: SearchPayload,
  skipFeedFilter = false,
  skipSingleCreator = false,
) {
  // Check ancestry in the same snapshot as the page or shape counts, including after folder moves.
  if (payload.folderRootUid) {
    whereClauses.push(`EXISTS (
      WITH RECURSIVE parents(id, parent_id, uid) AS (
        SELECT id, parent_id, uid FROM folders WHERE uid = ?
        UNION ALL SELECT f.id, f.parent_id, f.uid FROM folders f JOIN parents p ON f.id = p.parent_id
      ) SELECT 1 FROM parents WHERE uid = ?
    )`);
    params.push(payload.folderUid, payload.folderRootUid);
  }
  if (payload.assetUid) {
    whereClauses.push("a.uid = ?");
    params.push(payload.assetUid);
  }
  if (!skipFeedFilter && (payload.creatorScope === "feed" || payload.creatorScope === "unread")) {
    whereClauses.push("a.rowid_pk IN (SELECT asset_id FROM creator_feed" + (payload.creatorScope === "unread" ? " WHERE unread=1)" : ")"));
  }
  if (payload.creatorScope === "unassigned") {
    whereClauses.push("NOT EXISTS (SELECT 1 FROM asset_creators ac WHERE ac.asset_id=a.rowid_pk AND ac.creator_id NOT IN (SELECT id FROM creator_topics))");
  } else if (!skipSingleCreator && (payload.creatorIds?.length || payload.creatorScope === "favorites" || payload.creatorScope === "subscriptions" || payload.creatorGroup)) {
    const filters = [];
    if (payload.creatorIds?.length) {
      filters.push("c.id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(payload.creatorIds));
    }
    if (payload.creatorScope === "favorites") filters.push("c.favorite=1");
    if (payload.creatorScope === "subscriptions") filters.push("c.subscribed=1");
    if (payload.creatorGroup) {
      filters.push("c.id IN (SELECT creator_id FROM creator_group_members WHERE group_id=?)");
      params.push(payload.creatorGroup);
    }
    whereClauses.push(`a.rowid_pk IN (SELECT ac.asset_id FROM asset_creators ac
      JOIN creators c ON c.id=ac.creator_id WHERE ${filters.join(" AND ")})`);
  }
}

interface HandlerColorCacheState {
  wideHitCache: { key: string; set: Set<number> } | null;
}

// One synchronous query runs at a time per worker process; cache keys are tracked per Database handle.
const colorHitsCacheKey = new WeakMap<Database.Database, string>();
const colorHitsCacheCount = new WeakMap<Database.Database, number>();
const colorHitsTableReady = new WeakSet<Database.Database>();
const registeredColorHitDbs = new WeakSet<Database.Database>();
let activeWideHitSet: Set<number> | undefined;
function colorHit(id: number) { return Number(activeWideHitSet?.has(id)); }

const COLOR_HIT_BATCH_SIZE = 128;
const COLOR_HIT_BATCH_SQL = `INSERT OR IGNORE INTO _color_hits (blob_id) VALUES ${Array.from({ length: COLOR_HIT_BATCH_SIZE }, () => "(?)").join(",")}`;

function populateColorHits(db: Database.Database, matchedBlobIds: Int32Array): void {
  const len = matchedBlobIds.length;
  if (len === 0) return;
  let offset = 0;
  if (len >= COLOR_HIT_BATCH_SIZE) {
    const batchStmt = db.prepare(COLOR_HIT_BATCH_SQL);
    const chunk = new Array<number>(COLOR_HIT_BATCH_SIZE);
    while (offset + COLOR_HIT_BATCH_SIZE <= len) {
      for (let j = 0; j < COLOR_HIT_BATCH_SIZE; j++) {
        chunk[j] = matchedBlobIds[offset + j];
      }
      batchStmt.run(chunk);
      offset += COLOR_HIT_BATCH_SIZE;
    }
  }
  if (offset < len) {
    const ins = db.prepare("INSERT OR IGNORE INTO _color_hits (blob_id) VALUES (?)");
    for (; offset < len; offset++) {
      ins.run(matchedBlobIds[offset]);
    }
  }
}

function handleSearch(
  db: Database.Database,
  payload: SearchPayload,
  colorCacheState: HandlerColorCacheState,
): Record<string, unknown> {
  const isDeleted = payload.isDeleted ? 1 : 0;
  const limit = Math.max(1, Math.min(200, Math.trunc(payload.limit ?? 50)));
  const sort = payload.sort ?? "updated";
  const randomSeed = Math.trunc(payload.randomSeed ?? 0);
  const colorCacheKey = payload.colorFilter?.colorCacheKey;
  const caps = getDbCaps(db);
  const idxAtTag = caps.indexes.has("idx_at_tag") ? "INDEXED BY idx_at_tag" : "";
  const idxLiveName = caps.indexes.has("idx_assets_live_name") ? "INDEXED BY idx_assets_live_name" : "";
  const idxBlob = caps.indexes.has("idx_assets_blob") ? "INDEXED BY idx_assets_blob" : "";

  let usedTempTable = false;
  let populatedColorKey: string | undefined;
  let populatedColorCount = 0;
  const tx = db.transaction(() => {
    const revRow = db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string };
    const snapshotColorRev = Number(revRow.value);

    if (payload.colorFilter && payload.colorFilter.expectedColorRevision !== snapshotColorRev) {
      return {
        revisionMismatch: true,
        snapshotColorRev,
      };
    }

    const cteClauses: string[] = [];
    const cteParams: unknown[] = [];
    const drivingCtes: string[] = [];
    const whereClauses: string[] = ["a.is_deleted = ?"];
    const whereParams: unknown[] = [isDeleted];

    const feedOrder = !payload.workId && sort === "updated" && (payload.creatorScope === "feed" || payload.creatorScope === "unread");
    const hasCreatorFilter = Boolean(
      payload.creatorIds?.length ||
      payload.creatorGroup ||
      payload.creatorScope === "favorites" ||
      payload.creatorScope === "subscriptions" ||
      payload.creatorScope === "feed" ||
      payload.creatorScope === "unread",
    );
    const singleCreator =
      payload.creatorIds?.length === 1 &&
      !payload.creatorScope &&
      !payload.creatorGroup &&
      caps.indexes.has("creator_assets");
    const canUseSortIndex = !payload.workId && !payload.assetUid && (!hasCreatorFilter || feedOrder);

    const tagUsageReady = isTagUsageReady(db, caps);

    // Pre-resolve tag filter so rare tags can drive before 1-2 char terms are planned.
    let pendingTagFilter: { id: number; n: number | null; popular: boolean } | null = null;
    if (payload.tag) {
      const normTag = normalizeSearchText(payload.tag.trim());
      const tagRow = (
        caps.hasTagUsage
          ? db.prepare("SELECT tg.id, u.n FROM tags tg LEFT JOIN tag_usage u ON u.tag_id = tg.id WHERE tg.name_norm = ?").get(normTag)
          : db.prepare("SELECT tg.id, NULL AS n FROM tags tg WHERE tg.name_norm = ?").get(normTag)
      ) as { id: number; n: number | null } | undefined;
      if (!tagRow || (isDeleted === 0 && tagUsageReady && (tagRow.n ?? 0) === 0)) {
        return { revisionMismatch: false, snapshotColorRev, items: [], nextCursor: null };
      }
      const n = tagRow.n === null || tagRow.n === undefined ? null : Number(tagRow.n);
      const popular = isDeleted === 0 && tagUsageReady && n !== null && n > POPULAR_TAG_THRESHOLD;
      pendingTagFilter = { id: tagRow.id, n, popular };
    }

    // For broad folders probe membership in sort order. Small folders materialize a driving CTE.
    let broadFolder = false;
    if (payload.folderUid) {
      const size = db.prepare(`WITH RECURSIVE sub(id, n) AS (
        SELECT id, direct_count FROM folders WHERE uid = ?
        UNION ALL SELECT f.id, f.direct_count FROM folders f JOIN sub ON f.parent_id = sub.id WHERE ?
      ) SELECT SUM(n) AS n FROM sub`).get(payload.folderUid, Number(Boolean(payload.includeSubfolders))) as { n: number | null };
      broadFolder = (size.n ?? 0) > POPULAR_TAG_THRESHOLD;
    }

    // Process 3+ char positive terms first so they can drive any accompanying 1-2 char terms.
    const posTerms = (payload.terms ?? []).map((t) => t.trim()).filter(Boolean);
    const longTerms: string[] = [];
    const shortTerms: string[] = [];
    for (const term of posTerms) {
      if (countCodePoints(normalizeSearchText(term)) >= 3) longTerms.push(term);
      else shortTerms.push(term);
    }

    let termIdx = 0;
    for (const term of longTerms) {
      const name = `_t${termIdx++}`;
      const sub = buildTermMatchSubquery(term, isDeleted, cteParams, idxAtTag, idxLiveName);
      cteClauses.push(`${name}(rowid_pk) AS MATERIALIZED ${sub}`);
      drivingCtes.push(name);
    }

    if (pendingTagFilter) {
      if (!pendingTagFilter.popular && (drivingCtes.length === 0 || (pendingTagFilter.n !== null && pendingTagFilter.n <= POPULAR_TAG_THRESHOLD))) {
        cteClauses.push(
          `_tag_hits(rowid_pk) AS MATERIALIZED (SELECT atg.asset_id AS rowid_pk FROM asset_tags atg ${idxAtTag} WHERE atg.tag_id = ?)`,
        );
        cteParams.push(pendingTagFilter.id);
        drivingCtes.push("_tag_hits");
      } else {
        whereClauses.push("EXISTS (SELECT 1 FROM asset_tags atg WHERE atg.asset_id = a.rowid_pk AND atg.tag_id = ?)");
        whereParams.push(pendingTagFilter.id);
      }
    }

    if (payload.folderUid) {
      if (broadFolder && !payload.includeSubfolders) {
        whereClauses.push("EXISTS (SELECT 1 FROM asset_folders af WHERE af.asset_id = a.rowid_pk AND af.folder_id = (SELECT id FROM folders WHERE uid = ?))");
        whereParams.push(payload.folderUid);
      } else if (broadFolder && payload.includeSubfolders) {
        // Unary + keeps the lookup on asset_id instead of probing every folder for each asset.
        whereClauses.push(`EXISTS (
          WITH RECURSIVE sub(id) AS MATERIALIZED (
            SELECT id FROM folders WHERE uid = ?
            UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
          )
          SELECT 1 FROM asset_folders af WHERE af.asset_id = a.rowid_pk AND +af.folder_id IN sub
        )`);
        whereParams.push(payload.folderUid);
      } else if (drivingCtes.length === 0) {
        if (payload.includeSubfolders) {
          cteClauses.push(`_folder_hits(rowid_pk) AS MATERIALIZED (
            WITH RECURSIVE sub(id) AS MATERIALIZED (
              SELECT id FROM folders WHERE uid = ?
              UNION ALL SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
            )
            SELECT DISTINCT af.asset_id AS rowid_pk FROM sub CROSS JOIN asset_folders af WHERE af.folder_id = sub.id
          )`);
        } else {
          cteClauses.push(`_folder_hits(rowid_pk) AS MATERIALIZED (
            SELECT af.asset_id AS rowid_pk FROM asset_folders af WHERE af.folder_id = (SELECT id FROM folders WHERE uid = ?)
          )`);
        }
        cteParams.push(payload.folderUid);
        drivingCtes.push("_folder_hits");
      } else {
        appendFolderScope(whereClauses, whereParams, "a", payload.folderUid, payload.includeSubfolders);
      }
    }

    // Plan 1-2 char positive terms: Strategy S1 (sort-order EXISTS with +atg.tag_id) vs Strategy S2 (CTE UNION).
    for (const term of shortTerms) {
      const idx = termIdx++;
      const norm = normalizeSearchText(term);
      const likePat = `%${escapeLike(norm)}%`;
      let hasMatchingTags = false;
      let tagLinkSum = 0;
      if (tagUsageReady) {
        const probe = db.prepare(`
          SELECT count(*) AS tag_cnt, COALESCE(SUM(u.n), 0) AS link_sum
          FROM tags tg LEFT JOIN tag_usage u ON u.tag_id = tg.id
          WHERE tg.name_norm LIKE ? ESCAPE '\\'
        `).get(likePat) as { tag_cnt: number; link_sum: number };
        hasMatchingTags = probe.tag_cnt > 0;
        tagLinkSum = Number(probe.link_sum ?? 0);
      } else {
        hasMatchingTags = Boolean(
          db.prepare("SELECT 1 FROM tags WHERE name_norm LIKE ? ESCAPE '\\' LIMIT 1").get(likePat),
        );
      }

      const hasExistingDriver = drivingCtes.length > 0 || singleCreator || feedOrder || Boolean(payload.workId) || Boolean(payload.assetUid);
      let useExists = hasExistingDriver || isDeleted === 1;
      if (!useExists && canUseSortIndex) {
        if (tagLinkSum > POPULAR_TAG_THRESHOLD) {
          useExists = true;
        } else {
          const tailHits = Number(
            db.prepare(
              "SELECT count(*) FROM (SELECT name_norm FROM assets WHERE is_deleted = ? ORDER BY rowid_pk DESC LIMIT 200) WHERE instr(name_norm, ?) > 0",
            ).pluck().get(isDeleted, norm) ?? 0,
          );
          if (tailHits >= 4) useExists = true;
        }
      }

      if (useExists) {
        const checks = ["instr(a.name_norm, ?) > 0"];
        whereParams.push(norm);
        if (hasMatchingTags) {
          const ttName = `_tt${idx}`;
          cteClauses.push(`${ttName}(tag_id) AS MATERIALIZED (SELECT id FROM tags WHERE name_norm LIKE ? ESCAPE '\\')`);
          cteParams.push(likePat);
          // Unary + keeps the lookup on asset_tags PK (asset_id) instead of probing idx_at_tag per matched tag.
          checks.push(`EXISTS (SELECT 1 FROM asset_tags atg WHERE atg.asset_id = a.rowid_pk AND +atg.tag_id IN (SELECT tag_id FROM ${ttName}))`);
        }
        checks.push("EXISTS (SELECT 1 FROM asset_annotations aa WHERE aa.asset_rowid = a.rowid_pk AND instr(aa.annotation_norm, ?) > 0)");
        whereParams.push(norm);
        checks.push("EXISTS (SELECT 1 FROM note_bodies nb WHERE nb.asset_rowid = a.rowid_pk AND instr(nb.body, ?) > 0)");
        whereParams.push(norm);
        whereClauses.push(`(${checks.join(" OR ")})`);
      } else {
        const name = `_t${idx}`;
        const sub = buildTermMatchSubquery(term, isDeleted, cteParams, idxAtTag, idxLiveName);
        cteClauses.push(`${name}(rowid_pk) AS MATERIALIZED ${sub}`);
        drivingCtes.push(name);
      }
    }

    // Excluded terms: 1-2 char uses negated Strategy S1 EXISTS; 3+ char uses materialized CTE NOT IN.
    let negIdx = 0;
    for (const rawNeg of payload.excludedTerms ?? []) {
      const neg = rawNeg.trim();
      if (!neg) continue;
      const idx = negIdx++;
      const norm = normalizeSearchText(neg);
      if (countCodePoints(norm) >= 3) {
        const ntName = `_nt${idx}`;
        const sub = buildTermMatchSubquery(neg, isDeleted, cteParams, idxAtTag, idxLiveName);
        cteClauses.push(`${ntName}(rowid_pk) AS MATERIALIZED ${sub}`);
        whereClauses.push(`a.rowid_pk NOT IN (SELECT rowid_pk FROM ${ntName})`);
      } else {
        const likePat = `%${escapeLike(norm)}%`;
        const hasMatchingTags = Boolean(
          db.prepare("SELECT 1 FROM tags WHERE name_norm LIKE ? ESCAPE '\\' LIMIT 1").get(likePat),
        );
        const checks = ["instr(a.name_norm, ?) > 0"];
        whereParams.push(norm);
        if (hasMatchingTags) {
          const nttName = `_ntt${idx}`;
          cteClauses.push(`${nttName}(tag_id) AS MATERIALIZED (SELECT id FROM tags WHERE name_norm LIKE ? ESCAPE '\\')`);
          cteParams.push(likePat);
          checks.push(`EXISTS (SELECT 1 FROM asset_tags atg WHERE atg.asset_id = a.rowid_pk AND +atg.tag_id IN (SELECT tag_id FROM ${nttName}))`);
        }
        checks.push("EXISTS (SELECT 1 FROM asset_annotations aa WHERE aa.asset_rowid = a.rowid_pk AND instr(aa.annotation_norm, ?) > 0)");
        whereParams.push(norm);
        checks.push("EXISTS (SELECT 1 FROM note_bodies nb WHERE nb.asset_rowid = a.rowid_pk AND instr(nb.body, ?) > 0)");
        whereParams.push(norm);
        whereClauses.push(`NOT (${checks.join(" OR ")})`);
      }
    }

    let drivingCteName: string | undefined;
    if (drivingCtes.length === 1) {
      drivingCteName = drivingCtes[0];
    } else if (drivingCtes.length > 1) {
      cteClauses.push(
        `_driven(rowid_pk) AS MATERIALIZED (${drivingCtes.map((c) => `SELECT rowid_pk FROM ${c}`).join(" INTERSECT ")})`,
      );
      drivingCteName = "_driven";
    }

    const useSingleCreatorDrive =
      singleCreator && !feedOrder && !payload.workId && !payload.assetUid && !drivingCteName && !payload.grouped;

    // A sparse unread page can exhaust both halves of the library's random index.
    // Bound the probe so a large inbox can still stop early in random-key order.
    const sparseUnread = sort === "random" && payload.creatorScope === "unread" &&
      !payload.assetUid && !payload.workId && !drivingCteName &&
      !db.prepare("SELECT 1 FROM creator_feed WHERE unread=1 LIMIT 1 OFFSET ?").get(RANDOM_UNREAD_PROBE_LIMIT);
    const driveFromFeed = feedOrder || sparseUnread;
    appendAssetScope(whereClauses, whereParams, payload, driveFromFeed, useSingleCreatorDrive);
    if (payload.shapes?.length) {
      const shapes: string[] = [];
      for (const key of new Set(payload.shapes)) {
        if (Object.hasOwn(SHAPE_CONDITIONS, key)) shapes.push(SHAPE_CONDITIONS[key as keyof typeof SHAPE_CONDITIONS]);
        if (key === "custom" && payload.customRatio) {
          shapes.push("a.width * ? = a.height * ?");
          whereParams.push(payload.customRatio[1], payload.customRatio[0]);
        }
      }
      if (shapes.length) whereClauses.push(`a.width>0 AND a.height>0 AND (${shapes.join(" OR ")})`);
    }

    let useColorDrive = false;
    if (payload.colorFilter && (!payload.colorFilter.wideHit || payload.grouped)) {
      if (!colorHitsTableReady.has(db)) {
        db.exec("CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY)");
        colorHitsTableReady.add(db);
      }
      let colorHitCount: number;
      if (colorCacheKey && colorHitsCacheKey.get(db) === colorCacheKey) {
        usedTempTable = true;
        colorHitCount = colorHitsCacheCount.get(db) ?? POPULAR_TAG_THRESHOLD + 1;
      } else if (!payload.colorFilter.matchedBlobIds) {
        return {
          revisionMismatch: false,
          colorCacheMiss: true,
          snapshotColorRev,
        };
      } else {
        colorHitsCacheKey.delete(db);
        colorHitsCacheCount.delete(db);
        db.exec("DELETE FROM _color_hits");
        populateColorHits(db, payload.colorFilter.matchedBlobIds);
        populatedColorKey = colorCacheKey;
        populatedColorCount = payload.colorFilter.matchedBlobIds.length;
        colorHitCount = populatedColorCount;
        usedTempTable = true;
      }
      if (
        !drivingCteName &&
        !driveFromFeed &&
        !payload.workId &&
        !payload.assetUid &&
        !useSingleCreatorDrive &&
        colorHitCount <= POPULAR_TAG_THRESHOLD
      ) {
        useColorDrive = true;
      } else {
        whereClauses.push("a.blob_id IN (SELECT blob_id FROM _color_hits)");
      }
    }

    if (payload.ext) {
      whereClauses.push("a.ext = ?");
      whereParams.push(payload.ext.replace(/^\./, "").toLowerCase());
    }

    if (payload.mediaType) {
      whereClauses.push("a.media_type = ?");
      whereParams.push(payload.mediaType);
    }

    if (payload.minStar !== undefined) {
      whereClauses.push("a.star >= ?");
      whereParams.push(payload.minStar);
    }
    if (payload.maxStar !== undefined) {
      whereClauses.push("a.star <= ?");
      whereParams.push(payload.maxStar);
    }
    if (payload.updatedAfter !== undefined) {
      whereClauses.push("a.modification_time >= ?");
      whereParams.push(payload.updatedAfter);
    }
    if (payload.updatedBefore !== undefined) {
      whereClauses.push("a.modification_time <= ?");
      whereParams.push(payload.updatedBefore);
    }

    if (useSingleCreatorDrive) {
      whereClauses.push("ac.creator_id = ?");
      whereParams.push(payload.creatorIds![0]);
    }

    // Choose a matching page before applying the outer sort cursor. Ungrouped assets pass through.
    if (payload.grouped) {
      const extraMatch: string[] = [];
      if (drivingCteName) extraMatch.push(`a.rowid_pk IN (SELECT rowid_pk FROM ${drivingCteName})`);
      if (useColorDrive) extraMatch.push("a.blob_id IN (SELECT blob_id FROM _color_hits)");
      if (driveFromFeed) extraMatch.push(`a.rowid_pk IN (SELECT asset_id FROM creator_feed${payload.creatorScope === "unread" ? " WHERE unread=1" : ""})`);
      const matching = whereClauses.join(" AND ") + (extraMatch.length ? ` AND ${extraMatch.join(" AND ")}` : "");
      whereClauses.push(`NOT EXISTS (
        SELECT 1 FROM work_pages prev JOIN assets a ON a.rowid_pk=prev.asset_id
        WHERE prev.work_id=wp.work_id AND prev.page<wp.page AND ${matching}
      )`);
      whereParams.push(...whereParams);
    }
    if (driveFromFeed && payload.creatorScope === "unread") {
      whereClauses.push("feed.unread = 1");
    }
    if (payload.workId) {
      whereClauses.push("wp.work_id=?");
      whereParams.push(payload.workId);
    }

    const timestamp = feedOrder ? "feed.received" : "a.modification_time";
    const defaultDirection = sort === "name" || sort === "ext" ? "ASC" : "DESC";
    const direction = payload.sortOrder === "asc" ? "ASC" : payload.sortOrder === "desc" ? "DESC" : defaultDirection;
    const comparator = direction === "DESC" ? "<" : ">";
    let sortColumn = timestamp;
    if (sort === "published") sortColumn = caps.hasPublishedAt ? "a.published_at" : "a.rowid_pk";
    else if (sort === "btime") sortColumn = "a.btime";
    else if (sort === "name") sortColumn = "a.name COLLATE NOCASE";
    else if (sort === "size") sortColumn = "a.size";
    else if (sort === "rating") sortColumn = "a.star";
    else if (sort === "ext") sortColumn = "a.ext";

    const rowidColumn = feedOrder ? "feed.asset_id" : "a.rowid_pk";
    const nulls = sort === "published" && caps.hasPublishedAt ? " NULLS LAST" : "";
    let orderBySql =
      sort === "published" && !caps.hasPublishedAt
        ? `a.rowid_pk ${direction}`
        : `${sortColumn} ${direction}${nulls}, ${rowidColumn} ${direction}`;
    // SQLite advances its sorted cursor until LIMIT matching rows, including across random wrap.
    if (payload.colorFilter?.wideHit && !payload.grouped) {
      if (colorCacheKey && colorCacheState.wideHitCache?.key === colorCacheKey) {
        activeWideHitSet = colorCacheState.wideHitCache.set;
      } else if (!payload.colorFilter.matchedBlobIds) {
        return {
          revisionMismatch: false,
          colorCacheMiss: true,
          snapshotColorRev,
        };
      } else {
        const set = new Set(payload.colorFilter.matchedBlobIds);
        if (colorCacheKey) {
          colorCacheState.wideHitCache = { key: colorCacheKey, set };
        }
        activeWideHitSet = set;
      }
      if (!registeredColorHitDbs.has(db)) {
        db.function("color_hit", colorHit);
        registeredColorHitDbs.add(db);
      }
      whereClauses.push("color_hit(a.blob_id)");
    }

    if (payload.workId) {
      orderBySql = "wp.page ASC";
      if (payload.cursor) {
        whereClauses.push("wp.page>?");
        whereParams.push(Number(payload.cursor.sortValue));
      }
    } else if (sort === "published" && payload.cursor) {
      if (!caps.hasPublishedAt) {
        whereClauses.push(`a.rowid_pk ${comparator} ?`);
        whereParams.push(payload.cursor.rowidPk);
      } else if (payload.cursor.sortValue === "undated") {
        // Undated rows follow all known dates in both directions.
        whereClauses.push(`a.published_at IS NULL AND a.rowid_pk ${comparator} ?`);
        whereParams.push(payload.cursor.rowidPk);
      } else {
        whereClauses.push(`(a.published_at IS NULL OR (a.published_at, a.rowid_pk) ${comparator} (?, ?))`);
        whereParams.push(Number(payload.cursor.sortValue), payload.cursor.rowidPk);
      }
    } else if (sort !== "random" && payload.cursor) {
      whereClauses.push(`(${sortColumn} ${comparator} ? OR (${sortColumn} = ? AND ${rowidColumn} ${comparator} ?))`);
      const cursorVal = sort === "name" || sort === "ext"
        ? String(payload.cursor.sortValue)
        : Number(payload.cursor.sortValue);
      whereParams.push(cursorVal, cursorVal, payload.cursor.rowidPk);
    }

    let indexHint = "";
    const hasNonDrivingCreator = Boolean(
      payload.creatorIds?.length ||
      payload.creatorGroup ||
      payload.creatorScope === "favorites" ||
      payload.creatorScope === "subscriptions",
    );
    if (!drivingCteName && !driveFromFeed && !payload.workId && !payload.assetUid && !useSingleCreatorDrive && !useColorDrive && !hasNonDrivingCreator) {
      if (payload.ext && sort === "updated") {
        if (caps.indexes.has("idx_assets_ext_mod")) {
          indexHint = "INDEXED BY idx_assets_ext_mod";
        } else if (caps.indexes.has("idx_assets_ext") && caps.indexes.has("idx_assets_mod")) {
          const normExt = payload.ext.replace(/^\./, "").toLowerCase();
          const probeCount = Number(
            db.prepare(
              "SELECT count(*) FROM (SELECT 1 FROM assets INDEXED BY idx_assets_ext WHERE is_deleted = ? AND ext = ? LIMIT ?)",
            ).pluck().get(isDeleted, normExt, EXT_PROBE_LIMIT + 1) ?? 0,
          );
          indexHint = probeCount <= EXT_PROBE_LIMIT ? "INDEXED BY idx_assets_ext" : "INDEXED BY idx_assets_mod";
        } else if (caps.indexes.has("idx_assets_mod")) {
          indexHint = "INDEXED BY idx_assets_mod";
        }
      } else if (payload.mediaType && !payload.ext && sort === "updated") {
        if (caps.indexes.has("idx_assets_media_type_mod")) indexHint = "INDEXED BY idx_assets_media_type_mod";
        else if (caps.indexes.has("idx_assets_media_type")) indexHint = "INDEXED BY idx_assets_media_type";
      } else if (payload.minStar !== undefined && payload.minStar > 0 && sort !== "rating") {
        indexHint = "";
      } else {
        const desired =
          sort === "random" ? "idx_assets_random"
          : sort === "ext" ? "idx_assets_ext"
          : sort === "name" ? "idx_assets_name"
          : sort === "rating" ? (caps.indexes.has("idx_assets_star_pk") ? "idx_assets_star_pk" : "idx_assets_star")
          : sort === "size" ? "idx_assets_size"
          : sort === "btime" ? "idx_assets_btime"
          : sort === "published" ? (caps.hasPublishedAt ? "idx_assets_published" : "")
          : "idx_assets_mod";
        if (desired && caps.indexes.has(desired)) indexHint = `INDEXED BY ${desired}`;
      }
    }

    const workJoin = payload.grouped || payload.workId ? "LEFT JOIN work_pages wp ON wp.asset_id = a.rowid_pk" : "";
    let phase1FromClause: string;
    if (driveFromFeed) {
      phase1FromClause = `FROM creator_feed feed CROSS JOIN assets a ON a.rowid_pk = feed.asset_id ${workJoin}`;
    } else if (payload.workId) {
      phase1FromClause = "FROM work_pages wp CROSS JOIN assets a ON a.rowid_pk = wp.asset_id";
    } else if (payload.assetUid) {
      phase1FromClause = `FROM assets a ${workJoin}`;
    } else if (drivingCteName) {
      phase1FromClause = `FROM ${drivingCteName} drv CROSS JOIN assets a ON a.rowid_pk = drv.rowid_pk ${workJoin}`;
    } else if (useSingleCreatorDrive) {
      phase1FromClause = `FROM asset_creators ac INDEXED BY creator_assets CROSS JOIN assets a ON a.rowid_pk = ac.asset_id ${workJoin}`;
    } else if (useColorDrive) {
      phase1FromClause = `FROM _color_hits ch CROSS JOIN assets a ${idxBlob} ON a.blob_id = ch.blob_id ${workJoin}`;
    } else {
      phase1FromClause = `FROM assets a ${indexHint} ${workJoin}`;
    }

    const pickedCols = [
      "a.rowid_pk",
      ...(feedOrder ? ["feed.received AS _feed_received"] : []),
      ...(payload.grouped ? ["wp.work_id AS _work_id"] : []),
      ...(payload.workId ? ["wp.page AS _work_page"] : []),
    ].join(", ");

    const outerCols = `
      SELECT a.rowid_pk, a.uid, a.blob_id, b.content_hash, a.name, a.ext, a.media_type,
             a.size, a.width, a.height, a.has_thumbnail, a.star, a.modification_time,
             a.btime, a.mtime, a.random_key, a.is_deleted, b.palette_primary_css
             ${sort === "published" ? (caps.hasPublishedAt ? ", a.published_at" : ", NULL AS published_at") : ""}
             ${feedOrder ? ", picked._feed_received AS received" : ""}
             ${payload.grouped ? ", picked._work_id AS work_id" : ""}
             ${payload.workId ? ", picked._work_page AS work_page" : ""}
    `;

    const outerOrderBySql =
      sort === "random" ? "a.random_key ASC, a.rowid_pk ASC"
      : payload.workId ? "picked._work_page ASC"
      : feedOrder ? `picked._feed_received ${direction}, a.rowid_pk ${direction}`
      : sort === "published"
        ? (caps.hasPublishedAt ? `a.published_at ${direction} NULLS LAST, a.rowid_pk ${direction}` : `a.rowid_pk ${direction}`)
        : `${sortColumn} ${direction}, a.rowid_pk ${direction}`;

    const buildWithPrefix = (extraCtes: string[]) => {
      const all = [...cteClauses, ...extraCtes];
      return `WITH ${all.join(",\n")}`;
    };

    let rows: Array<Record<string, unknown>> = [];
    let nextCursor: { sortValue: string | number; rowidPk: number; segment?: 0 | 1 } | null = null;

    if (sort === "random") {
      const seg = payload.cursor?.segment ?? 0;
      const runSeg = (segment: 0 | 1, need: number, cur?: { sortValue: number; rowidPk: number }) => {
        const segWhere = [...whereClauses];
        const segParams = [...whereParams];
        if (segment === 0) {
          segWhere.push("a.random_key >= ?");
          segParams.push(randomSeed);
        } else {
          segWhere.push("a.random_key < ?");
          segParams.push(randomSeed);
        }
        if (cur) {
          segWhere.push("(a.random_key, a.rowid_pk) > (?, ?)");
          segParams.push(cur.sortValue, cur.rowidPk);
        }
        segParams.push(need);
        const sql = `${buildWithPrefix([
          `picked AS MATERIALIZED (
            SELECT ${pickedCols}
            ${phase1FromClause}
            WHERE ${segWhere.join(" AND ")}
            ORDER BY a.random_key ASC, a.rowid_pk ASC
            LIMIT ?
          )`,
        ])}
        ${outerCols}
        FROM picked
        CROSS JOIN assets a ON a.rowid_pk = picked.rowid_pk
        CROSS JOIN blobs b ON b.id = a.blob_id
        ORDER BY ${outerOrderBySql}`;
        return db.prepare(sql).all(...cteParams, ...segParams) as Array<Record<string, unknown>>;
      };

      const fetchTarget = limit + 1;
      const segRows = runSeg(
        seg,
        fetchTarget,
        payload.cursor ? { sortValue: Number(payload.cursor.sortValue), rowidPk: payload.cursor.rowidPk } : undefined,
      );
      rows = segRows.slice(0, limit);
      let usedSeg: 0 | 1 = seg;

      if (seg === 0 && rows.length < limit) {
        const wrapRows = runSeg(1, limit - rows.length + 1);
        rows = [...rows, ...wrapRows.slice(0, limit - rows.length)];
        if (wrapRows.length > 0) usedSeg = 1;
      }

      if (rows.length === limit) {
        const last = rows[rows.length - 1];
        nextCursor = { sortValue: Number(last.random_key), rowidPk: Number(last.rowid_pk), segment: usedSeg };
      }
    } else {
      const fetchLimit = limit + 1;
      const sql = `${buildWithPrefix([
        `picked AS MATERIALIZED (
          SELECT ${pickedCols}
          ${phase1FromClause}
          WHERE ${whereClauses.join(" AND ")}
          ORDER BY ${orderBySql}
          LIMIT ?
        )`,
      ])}
      ${outerCols}
      FROM picked
      CROSS JOIN assets a ON a.rowid_pk = picked.rowid_pk
      CROSS JOIN blobs b ON b.id = a.blob_id
      ORDER BY ${outerOrderBySql}`;
      const fetched = db.prepare(sql).all(...cteParams, ...whereParams, fetchLimit) as Array<Record<string, unknown>>;
      const hasMore = fetched.length > limit;
      rows = fetched.slice(0, limit);
      if (hasMore && rows.length > 0) {
        const last = rows[rows.length - 1];
        nextCursor = {
          sortValue: payload.workId
            ? Number(last.work_page)
            : sort === "published"
              ? (last.published_at == null ? "undated" : Number(last.published_at))
            : sort === "btime"
              ? Number(last.btime)
              : sort === "name"
                ? String(last.name)
                : sort === "size"
                  ? Number(last.size)
                  : sort === "rating"
                    ? Number(last.star)
                    : sort === "ext"
                      ? String(last.ext)
                      : Number(feedOrder ? last.received : last.modification_time),
          rowidPk: Number(last.rowid_pk),
        };
      }
    }

    if (payload.grouped && rows.length) {
      const ids = [...new Set(rows.map(row => row.work_id).filter(Boolean))];
      const counts = db.prepare(`SELECT p.work_id, count(*) AS n FROM work_pages p
        JOIN assets a ON a.rowid_pk=p.asset_id WHERE a.is_deleted=0
        AND p.work_id IN (SELECT value FROM json_each(?)) GROUP BY p.work_id`)
        .all(JSON.stringify(ids)) as { work_id: string; n: number }[];
      const byWork = new Map(counts.map(row => [row.work_id, row.n]));
      for (const row of rows) row.pages = byWork.get(String(row.work_id)) ?? 0;
    }
    return {
      revisionMismatch: false,
      snapshotColorRev,
      items: rows,
      nextCursor,
    };
  });

  try {
    const result = tx();
    if (populatedColorKey && !result.revisionMismatch && !result.colorCacheMiss) {
      colorHitsCacheKey.set(db, populatedColorKey);
      colorHitsCacheCount.set(db, populatedColorCount);
    }
    return result;
  } catch (error) {
    if (usedTempTable) {
      colorHitsCacheKey.delete(db);
      colorHitsCacheCount.delete(db);
      try {
        db.exec("DELETE FROM _color_hits");
      } catch {
        // ignore cleanup errors while unwinding query failure
      }
    }
    throw error;
  } finally {
    activeWideHitSet = undefined;
    if (usedTempTable && !colorCacheKey) {
      colorHitsCacheKey.delete(db);
      colorHitsCacheCount.delete(db);
      db.exec("DELETE FROM _color_hits");
    }
  }
}

export function createReadWorkerHandler(
  db: Database.Database,
  configuredIndex: string | undefined,
  deps: ReadWorkerDeps,
  options?: ReadWorkerHandlerOptions,
): (msg: ReadWorkerMessage) => unknown {
  const {
    indexedRead,
    refreshIndex,
    releaseQueryIndex,
    folderSql,
    listCreators,
    listCreatorsSummary,
    creatorSortStats,
    computeCreatorUsage,
    creatorPreviews,
    creatorDetail,
    readCreatorAvatarBlobBytesFromDb,
    resolveCreatorAvatarFromDb,
    parseSocialAvatarUrl,
    resolveMediaAccess,
    scanAnchor,
    classifyMediaType,
  } = deps;
  const allowTestSql = Boolean(options?.allowTestSql || process.env.VAULT_ALLOW_TEST_SQL === "1");
  const colorCacheState: HandlerColorCacheState = { wideHitCache: null };

  return (msg: ReadWorkerMessage): unknown => {
    const indexPath = msg.skipIndex ? undefined : configuredIndex;
    if (msg.op === "releaseQueryIndex") {
      releaseQueryIndex();
      colorCacheState.wideHitCache = null;
      colorHitsCacheKey.delete(db);
      colorHitsCacheCount.delete(db);
      try {
        db.exec("DELETE FROM _color_hits");
      } catch {
        // _color_hits may not exist yet on a fresh handle
      }
      return { released: true };
    }

    if (msg.op === "ping") {
      const rev = (db.prepare("SELECT value FROM meta WHERE key = 'color_revision'").get() as { value: string }).value;
      return { colorRevision: Number(rev), tempDir: options?.tempDir ?? process.env.TEMP ?? process.env.SQLITE_TMPDIR ?? "" };
    }

    if (msg.op === "refreshIndex" && indexPath) {
      const result = refreshIndex(db, indexPath);
      return result;
    }

    if (msg.op === "findKnownSyncItems") {
      const { creatorId, keys, md5s, full } = msg.payload as {
        creatorId: string; keys: string[]; md5s: string[]; full: boolean;
      };
      return db.transaction(() => deps.findKnownSyncItems(db, creatorId, keys, md5s, full))();
    }

    if (msg.op === "creatorActivity") {
      const { since, live } = msg.payload as { since: number; live?: import("./creator-tasks.js").LiveSync };
      return db.transaction(() => deps.taskActivity(db, since, live))();
    }

    if (msg.op === "creatorDetail") {
      const { creatorId } = msg.payload as { creatorId: string };
      return db.transaction(() => {
        const detail = creatorDetail(db, creatorId, parseSocialAvatarUrl);
        const cover = detail.banner && db.prepare(`SELECT a.uid, a.ext, a.name, b.content_hash, b.size
          FROM assets a JOIN blobs b ON b.id=a.blob_id WHERE a.uid=? AND a.is_deleted=0`).get(detail.banner.id);
        return { detail, cover };
      })();
    }

    if (msg.op === "pendingCreatorOriginals") {
      const { id } = msg.payload as { id: string };
      // The size limit matches most assets. Start with this creator's membership
      // and skip indexed versions before reading blob metadata on disk.
      return db.prepare(`SELECT a.uid, a.rowid_pk id, a.blob_id blob, b.content_hash hash
        FROM asset_creators ac INDEXED BY creator_assets
        CROSS JOIN assets a ON a.rowid_pk = ac.asset_id
        CROSS JOIN blobs b ON b.id = a.blob_id
        WHERE ac.creator_id = ? AND a.is_deleted = 0 AND a.media_type = 'image'
          AND a.size <= 268435456 AND NOT EXISTS (
            SELECT 1 FROM creator_image_signatures s
            WHERE s.asset_id = a.rowid_pk AND s.blob_id = a.blob_id
          )`).all(id);
    }
    if (msg.op === "creatorSortStats") return creatorSortStats(db);
    if (msg.op === "listCreatorsSummary") {
      return db.transaction(() => listCreatorsSummary(db))();
    }
    if (msg.op === "listCreators") {
      return db.transaction(() => listCreators(db))();
    }

    if (msg.op === "computeCreatorUsage") {
      return db.transaction(() => computeCreatorUsage(db))();
    }

    if (msg.op === "creatorPreviews") {
      const { creatorIds } = msg.payload as { creatorIds: string[] };
      return db.transaction(() => creatorPreviews(db, creatorIds))();
    }

    if (msg.op === "readCreatorAvatarBlobBytes") {
      const { hash } = msg.payload as { hash: string };
      return readCreatorAvatarBlobBytesFromDb(db, hash);
    }

    if (msg.op === "search") {
      const payload = (msg.payload ?? {}) as SearchPayload;
      // The compact index does not contain creator membership.
      const creatorFilter = payload.grouped || payload.workId || payload.creatorScope || payload.creatorGroup || payload.creatorIds?.length;
      const result = indexedRead(db, creatorFilter ? undefined : indexPath, (reader, indexed) => {
        if (indexed && payload.colorFilter) reader.exec("CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY)");
        return handleSearch(reader, payload, colorCacheState);
      });
      const items = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : [];
      if (items.length > 0) {
        const placeholders = items.map(() => "?").join(",");
        const annRows = db.prepare(`
          SELECT asset_uid, COUNT(*) AS total
          FROM item_region_annotations
          WHERE asset_uid IN (${placeholders})
          GROUP BY asset_uid
        `).all(...items.map((row) => String(row.uid))) as Array<{ asset_uid: string; total: number }>;
        const annCounts = new Map<string, number>();
        for (const entry of annRows) annCounts.set(entry.asset_uid, Number(entry.total) || 0);
        // Search already returned the primary keys. Looking up every UID again causes
        // a random disk seek per tile on large libraries, even with no favorites.
        const favoriteIds = new Set(
          db.prepare(
            `SELECT asset_id FROM asset_tags
             WHERE tag_id = (SELECT id FROM tags WHERE name_norm = '收藏')
               AND asset_id IN (${placeholders})`,
          ).pluck().all(...items.map((row) => row.rowid_pk)),
        );
        for (const row of items) {
          row.annotation_count = annCounts.get(String(row.uid)) ?? 0;
          row.favorite = favoriteIds.has(row.rowid_pk);
        }
      }
      return result;
    }

    if (msg.op === "listPendingPhashItems") {
      const payload = msg.payload as { afterId: string | null; limit: number; version: number; imageExtensions: string[] };
      if (payload.imageExtensions.length === 0) {
        return { items: [], nextCursor: null };
      }
      const limit = Math.max(1, Math.min(100, Math.trunc(payload.limit)));
      const extensionPlaceholders = payload.imageExtensions.map(() => "?").join(",");
      const decoded = decodePhashCursor(payload.afterId);
      let curVer = decoded ? decoded.version : -1;
      let curId = decoded ? decoded.blobId : 0;

      type PendingPhashBlobRow = { id: number; phash_version: number };
      type PendingPhashAssetRow = {
        blobId: number;
        id: string;
        name: string;
        ext: string;
        size: number;
        width: number;
        height: number;
        modificationTime: number;
        rating: number;
        isDeleted: number;
        thumbnailPath: null;
        contentHash: string;
      };

      return db.transaction(() => {
        const fetchLower = db.prepare(`
          SELECT b.id, b.phash_version
          FROM blobs b INDEXED BY idx_blobs_phash_ver
          WHERE b.phash_version < ?
            AND (b.phash_version, b.id) > (?, ?)
          ORDER BY b.phash_version ASC, b.id ASC
          LIMIT ?
        `);
        const fetchUpper = db.prepare(`
          SELECT b.id, b.phash_version
          FROM blobs b INDEXED BY idx_blobs_phash_ver
          WHERE b.phash_version > ?
            AND (b.phash_version, b.id) > (?, ?)
          ORDER BY b.phash_version ASC, b.id ASC
          LIMIT ?
        `);

        const fetchBlobChunk = (maxRows: number): PendingPhashBlobRow[] => {
          const rows = curVer < payload.version
            ? (fetchLower.all(payload.version, curVer, curId, maxRows) as PendingPhashBlobRow[])
            : [];
          if (rows.length < maxRows) {
            const upperVer = curVer > payload.version ? curVer : payload.version;
            const upperId = curVer > payload.version ? curId : 0;
            const upperRows = fetchUpper.all(payload.version, upperVer, upperId, maxRows - rows.length) as PendingPhashBlobRow[];
            if (upperRows.length > 0) rows.push(...upperRows);
          }
          return rows;
        };

        const items: Array<Omit<PendingPhashAssetRow, "blobId">> = [];
        let scannedBlobs = 0;
        let exhausted = false;
        let lastCursor: { version: number; blobId: number } | null = null;

        while (items.length < limit && scannedBlobs < PHASH_BLOB_SCAN_BUDGET) {
          const subChunkLimit = scannedBlobs === 0
            ? Math.min(PHASH_BLOB_SCAN_BUDGET, PHASH_BLOB_SUBCHUNK_MAX, Math.max(limit * 2, 128))
            : Math.min(PHASH_BLOB_SCAN_BUDGET - scannedBlobs, PHASH_BLOB_SUBCHUNK_MAX);
          const blobRows = fetchBlobChunk(subChunkLimit);
          if (blobRows.length === 0) {
            exhausted = true;
            break;
          }
          scannedBlobs += blobRows.length;

          const blobPlaceholders = blobRows.map(() => "?").join(",");
          const assetRows = db.prepare(`
            SELECT a.blob_id AS blobId, a.uid AS id, a.name, a.ext, a.size, a.width, a.height,
              a.modification_time AS modificationTime, a.star AS rating, a.is_deleted AS isDeleted,
              NULL AS thumbnailPath, b.content_hash AS contentHash
            FROM assets a INDEXED BY idx_assets_blob
            CROSS JOIN blobs b ON b.id = a.blob_id
            WHERE a.blob_id IN (${blobPlaceholders})
              AND a.is_deleted = 0 AND a.media_type = 'image'
              AND lower(ltrim(trim(a.ext), '.')) IN (${extensionPlaceholders})
          `).all(...blobRows.map((row) => row.id), ...payload.imageExtensions) as PendingPhashAssetRow[];

          const canonicalByBlob = new Map<number, PendingPhashAssetRow>();
          for (const row of assetRows) {
            const existing = canonicalByBlob.get(row.blobId);
            if (!existing || row.id < existing.id) {
              canonicalByBlob.set(row.blobId, row);
            }
          }

          let hitLimit = false;
          for (let i = 0; i < blobRows.length; i += 1) {
            const blob = blobRows[i];
            curVer = blob.phash_version;
            curId = blob.id;
            lastCursor = { version: blob.phash_version, blobId: blob.id };
            const candidate = canonicalByBlob.get(blob.id);
            if (candidate) {
              const { blobId: _blobId, ...item } = candidate;
              void _blobId;
              items.push(item);
              if (items.length >= limit) {
                if (i === blobRows.length - 1 && blobRows.length < subChunkLimit) {
                  exhausted = true;
                }
                hitLimit = true;
                break;
              }
            }
          }
          if (hitLimit) break;
          if (blobRows.length < subChunkLimit) {
            exhausted = true;
            break;
          }
        }

        const nextCursor = exhausted || !lastCursor ? null : encodePhashCursor(lastCursor.version, lastCursor.blobId);
        return { items, nextCursor };
      })();
    }

    if (msg.op === "scanAnchor") {
      const { id, threshold, version } = msg.payload as { id: string; threshold: number; version: number };
      return scanAnchor(db, "vault", id, threshold, version, classifyMediaType);
    }

    if (msg.op === "getCachedPhashes") {
      const payload = msg.payload as { itemIds: string[]; version: number };
      if (payload.itemIds.length === 0) {
        return [];
      }
      const placeholders = payload.itemIds.map(() => "?").join(",");
      // Keep the bounded UID batch first. Starting at phash_version can visit the entire cache per batch.
      const result = db.prepare(`
        SELECT a.uid AS itemId, a.modification_time AS modificationTime,
          '' AS thumbnailPath, b.phash_hi AS hashHi, b.phash_lo AS hashLo,
          b.content_hash AS contentHash
        FROM assets a
        CROSS JOIN blobs b ON b.id = a.blob_id
        WHERE a.uid IN (${placeholders}) AND b.phash_version = ?
          AND b.phash_hi IS NOT NULL AND b.phash_lo IS NOT NULL
      `).all(...payload.itemIds, payload.version);
      return result;
    }

    if (msg.op === "getAssetDetail") {
      const { assetUid } = msg.payload as { assetUid: string };
      const asset = db
        .prepare(
          `SELECT a.*, b.content_hash, b.detected_mime, b.palettes_json, b.palette_primary_css,
                  aa.annotation
           FROM assets a
           JOIN blobs b ON b.id = a.blob_id
           LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
           WHERE a.uid = ?`,
        )
        .get(assetUid) as Record<string, unknown> | undefined;
      if (!asset) {
        return null;
      }
      const tags = (
        db
          .prepare("SELECT t.name FROM tags t JOIN asset_tags atg ON atg.tag_id = t.id WHERE atg.asset_id = ? ORDER BY t.name")
          .all(asset.rowid_pk) as Array<{ name: string }>
      ).map((t) => t.name);
      const folderRows = db
        .prepare("SELECT f.uid, f.full_path FROM folders f JOIN asset_folders af ON af.folder_id = f.id WHERE af.asset_id = ?")
        .all(asset.rowid_pk) as Array<{ uid: string; full_path: string }>;
      const folders = folderRows.map((f) => f.uid);
      const folderPaths = folderRows.map((f) => f.full_path);
      const sourceKeys = db.prepare("SELECT source_key FROM creator_sync_items WHERE asset_id=? ORDER BY source_key")
        .pluck().all(asset.rowid_pk);
      const artists = (
        db.prepare(`SELECT c.id, c.name
          FROM asset_creators ac JOIN creators c ON c.id=ac.creator_id
          WHERE ac.asset_id=? AND c.id NOT IN (SELECT id FROM creator_topics)
          ORDER BY c.name`).all(asset.rowid_pk) as Array<{ id: string; name: string }>
      ).map((row) => {
        const resolved = resolveCreatorAvatarFromDb(db, row.id, { includeAssetFallback: false });
        return {
          id: row.id, name: row.name,
          avatar: resolved.avatar?.kind === "asset" ? resolved.avatar.id : null,
          modified: resolved.avatar?.kind === "asset" ? resolved.avatar.modificationTime : null,
          avatarHash: resolved.avatar?.kind === "social" ? resolved.avatar.hash : null,
        };
      });
      return { ...asset, tags, folders, folderPaths, sourceKeys, artists };
    }

    if (msg.op === "getFolderTree") {
      if (msg.payload === "structure") return db.prepare(folderSql.structure).all() as FolderNodeRow[];
      const rows = indexedRead(db, indexPath, (reader, indexed) =>
        reader.prepare(indexed ? "SELECT * FROM folder_tree ORDER BY rowid" : folderSql.full).all() as FolderNodeRow[]);
      return rows;
    }

    if (msg.op === "getFolderCovers") {
      const { ids, root } = msg.payload as { ids: string[]; root: string | null };
      return db.prepare(folderSql.covers).all({ ids: JSON.stringify(ids), root });
    }

    if (msg.op === "resolveMediaAccess") {
      const result = resolveMediaAccess(db, msg.payload as Parameters<typeof resolveMediaAccess>[1]);
      return result;
    }

    if (msg.op === "countTaggedItems") {
      return db.prepare(`SELECT COUNT(*) FROM assets a WHERE a.is_deleted = 0
        AND EXISTS (SELECT 1 FROM asset_tags t WHERE t.asset_id = a.rowid_pk)`).pluck().get();
    }

    if (msg.op === "listTags") {
      const seeded = db.prepare("SELECT tags_ready FROM library_stats WHERE id=1").pluck().get();
      const caps = getDbCaps(db);
      const usageIdx = caps.indexes.has("idx_tag_usage_n") ? "INDEXED BY idx_tag_usage_n" : "";
      const rows = seeded ? db.prepare(
        `SELECT t.id, t.name, u.n AS count FROM tag_usage u ${usageIdx} CROSS JOIN tags t ON t.id=u.tag_id
           WHERE u.n>0 ORDER BY u.n DESC, t.name COLLATE NOCASE ASC`).all()
        : indexedRead(db, indexPath, (reader, indexed) => reader.prepare(indexed
          ? "SELECT * FROM tag_counts ORDER BY count DESC, name COLLATE NOCASE ASC"
          : `SELECT t.id, t.name, COALESCE(counts.n,0) AS count
           FROM tags t LEFT JOIN (
             SELECT tag_id, COUNT(*) AS n FROM asset_tags INDEXED BY idx_at_tag
             WHERE asset_id NOT IN (SELECT rowid_pk FROM assets INDEXED BY idx_assets_mtime WHERE is_deleted = 1)
             GROUP BY tag_id
           ) counts ON t.id = counts.tag_id
           ORDER BY counts.n DESC, t.name COLLATE NOCASE ASC`).all());
      return rows;
    }

    if (msg.op === "listShares") {
      const rows = db
        .prepare(
          `SELECT s.id, s.name, s.root_folder_uid, s.target_kind, s.target_name AS root_folder_path,
                  s.password_hash, s.password_salt,
                  s.allow_original_download, s.status, s.created_at, s.updated_at,
                  s.expires_at, s.revoked_at, s.session_version, s.last_accessed_at, s.access_count
           FROM share_targets s
           ORDER BY s.created_at DESC`,
        )
        .all();
      return rows;
    }

    if (msg.op === "getShareByTokenHash") {
      const { tokenHash, now } = msg.payload as { tokenHash: string; now: number };
      const row = db
        .prepare(
          `SELECT s.* FROM share_targets s
           WHERE s.target_name IS NOT NULL AND s.token_hash = ?
             AND s.status = 'active'
             AND s.revoked_at IS NULL
             AND (s.expires_at IS NULL OR s.expires_at > ?)`,
        )
        .get(tokenHash, now);
      return row ?? null;
    }

    if (msg.op === "getShapeCounts") {
      const payload = (msg.payload ?? {}) as SearchPayload;
      const { folderUid, includeSubfolders, isDeleted } = payload;
      const deletedFlag = isDeleted ? 1 : 0;
      const creatorFilter = Boolean(payload.creatorScope || payload.creatorGroup || payload.creatorIds?.length);
      const isGlobal = !folderUid && !payload.folderRootUid && !payload.assetUid && !creatorFilter;
      const shapeKeys = Object.keys(SHAPE_CONDITIONS).map((key) => `"${key}"`).join(",");
      const fields = Object.entries(SHAPE_CONDITIONS).map(([key, sql]) => `count(*) FILTER (WHERE ${sql}) AS "${key}"`);
      return indexedRead(db, creatorFilter ? undefined : indexPath, (reader, indexed) => {
        const rCaps = getDbCaps(reader);
        if (indexed && isGlobal && rCaps.hasShapeCountsTable) {
          const row = reader.prepare(`SELECT ${shapeKeys} FROM shape_counts WHERE is_deleted = ?`).get(deletedFlag);
          if (row) return row;
        }
        if (isGlobal && rCaps.hasLibraryStats) {
          const stats = reader.prepare("SELECT ready, total, trash FROM library_stats WHERE id = 1").get() as
            | { ready: number; total: number; trash: number }
            | undefined;
          if (stats?.ready === 1 && (deletedFlag === 0 ? stats.total === 0 : stats.trash === 0)) {
            return emptyShapeCounts();
          }
        }
        const where: string[] = ["a.is_deleted = ?"];
        const params: unknown[] = [deletedFlag];
        appendFolderScope(where, params, "a", folderUid, includeSubfolders);
        appendAssetScope(where, params, payload);
        const dimsHint = isGlobal && rCaps.indexes.has("idx_assets_dims") ? "INDEXED BY idx_assets_dims" : "";
        return reader.prepare(`SELECT ${fields.join(",")} FROM assets a ${dimsHint} WHERE ${where.join(" AND ")} AND a.width>0 AND a.height>0`).get(...params);
      });
    }

    if (msg.op === "listRegionAnnotations") {
      const { itemId } = msg.payload as { itemId: string };
      const rows = db.prepare(`SELECT id, asset_uid AS itemId, x, y, width, height, note, color,
        created_at AS createdAt, updated_at AS updatedAt FROM item_region_annotations
        WHERE asset_uid = ? ORDER BY created_at, id`).all(itemId);
      return rows;
    }

    if (msg.op === "listTagGroups") {
      const groups = db
        .prepare("SELECT id, name, color, order_index FROM tag_groups ORDER BY order_index ASC, name COLLATE NOCASE ASC")
        .all() as Array<{ id: string; name: string; color: string | null; order_index: number }>;
      const members = db
        .prepare("SELECT m.group_id, t.name FROM tag_group_members m JOIN tags t ON t.id = m.tag_id ORDER BY t.name COLLATE NOCASE ASC")
        .all() as Array<{ group_id: string; name: string }>;
      const byGroup = new Map<string, string[]>();
      for (const m of members) {
        const list = byGroup.get(m.group_id) ?? [];
        list.push(m.name);
        byGroup.set(m.group_id, list);
      }
      return groups.map((g) => ({ ...g, tags: byGroup.get(g.id) ?? [] }));
    }

    if (msg.op === "statsBaseline") {
      // One SQLite snapshot. Subtract changes already observed by the triggers so
      // writes concurrent with the scan survive publication on the writer.
      const result = db.transaction(() => indexedRead(db, indexPath, (reader, indexed) => {
        if (indexed) {
          const delta = db.prepare<[], { total: number; trash: number; blobs: number }>(
            "SELECT total,trash,blobs FROM library_stats WHERE id=1 AND ready=0").get();
          return delta && reader.prepare("SELECT total-@total AS total, trash-@trash AS trash, blobs-@blobs AS blobs FROM totals").get(delta);
        }
        return db.prepare(`
        SELECT (SELECT COUNT(*) FROM assets INDEXED BY idx_assets_mtime WHERE is_deleted=0) - total AS total,
               (SELECT COUNT(*) FROM assets INDEXED BY idx_assets_mtime WHERE is_deleted=1) - trash AS trash,
               (SELECT COUNT(*) FROM blobs INDEXED BY idx_blobs_color_rev WHERE gc_state='live') - blobs AS blobs
        FROM library_stats WHERE id=1 AND ready=0`).get();
      }))();
      return result ?? null;
    }

    if (msg.op === "listCatalogPage") {
      const payload = (msg.payload ?? {}) as CatalogPagePayload;
      const limit = Math.max(1, Math.min(5000, Math.trunc(payload.limit ?? 2000)));
      const scope = payload.scope === "deleted" || payload.scope === "live" ? payload.scope : "all";
      const folderIds = (payload.folderIds ?? []).map((id) => id.trim()).filter(Boolean);
      const includeFolders = payload.includeFolders === true;
      const includeTags = payload.includeTags === true;

      const tx = db.transaction(() => {
        let fetched: Array<{
          rowid_pk: number;
          uid: string;
          name: string;
          ext: string;
          size: number;
          width: number;
          height: number;
          modification_time: number;
          is_deleted: number;
          source_url: string;
          annotation: string | null;
          content_hash?: string;
          star?: number;
        }>;
        let nextCursor: CatalogCursorPayload | null = null;

        if (payload.similarityImages) {
          const after = payload.cursor?.mode === "rowid" ? payload.cursor.rowidPk : 0;
          fetched = db.prepare(`SELECT a.rowid_pk,a.uid,a.name,a.ext,a.size,a.width,a.height,a.modification_time,
            a.is_deleted,a.star,b.content_hash,'' source_url,NULL annotation
            FROM assets a JOIN blobs b ON b.id=a.blob_id
            WHERE a.rowid_pk>? AND +a.is_deleted=0 AND +a.media_type='image' ORDER BY a.rowid_pk LIMIT ?`)
            .all(after, limit + 1) as typeof fetched;
          if (fetched.length > limit) {
            fetched.pop();
            nextCursor = { mode: "rowid", rowidPk: fetched[limit - 1].rowid_pk };
          }
        } else if (folderIds.length > 0) {
          const afterRowid = payload.cursor?.mode === "rowid" ? payload.cursor.rowidPk : 0;
          const placeholders = folderIds.map(() => "?").join(", ");
          const deletedClause =
            scope === "all" ? "" : scope === "deleted" ? "AND a.is_deleted = 1" : "AND a.is_deleted = 0";
          fetched = db
            .prepare(
              `SELECT DISTINCT a.rowid_pk, a.uid, a.name, a.ext, a.size, a.width, a.height,
                      a.modification_time, a.is_deleted, a.source_url, aa.annotation
               FROM folders f
               JOIN asset_folders af ON af.folder_id = f.id
               JOIN assets a ON a.rowid_pk = af.asset_id
               LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
               WHERE f.uid IN (${placeholders}) AND af.asset_id > ? ${deletedClause}
               ORDER BY af.asset_id ASC
               LIMIT ?`,
            )
            .all(...folderIds, afterRowid, limit + 1) as typeof fetched;
          const hasMore = fetched.length > limit;
          if (hasMore) fetched = fetched.slice(0, limit);
          if (hasMore && fetched.length > 0) {
            nextCursor = { mode: "rowid", rowidPk: Number(fetched[fetched.length - 1]!.rowid_pk) };
          }
        } else if (scope === "deleted") {
          const where = ["a.is_deleted = 1"];
          const params: unknown[] = [];
          if (payload.cursor?.mode === "mod") {
            where.push("(a.modification_time < ? OR (a.modification_time = ? AND a.rowid_pk < ?))");
            params.push(payload.cursor.modificationTime, payload.cursor.modificationTime, payload.cursor.rowidPk);
          }
          params.push(limit + 1);
          fetched = db
            .prepare(
              `SELECT a.rowid_pk, a.uid, a.name, a.ext, a.size, a.width, a.height,
                      a.modification_time, a.is_deleted, a.source_url, aa.annotation
               FROM assets a
               LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
               WHERE ${where.join(" AND ")}
               ORDER BY a.modification_time DESC, a.rowid_pk DESC
               LIMIT ?`,
            )
            .all(...params) as typeof fetched;
          const hasMore = fetched.length > limit;
          if (hasMore) fetched = fetched.slice(0, limit);
          if (hasMore && fetched.length > 0) {
            const last = fetched[fetched.length - 1]!;
            nextCursor = {
              mode: "mod",
              modificationTime: Number(last.modification_time),
              rowidPk: Number(last.rowid_pk),
            };
          }
        } else {
          const afterRowid = payload.cursor?.mode === "rowid" ? payload.cursor.rowidPk : 0;
          // Unary '+' on is_deleted preserves INTEGER PRIMARY KEY scan and avoids temp B-tree sort.
          const whereClause = scope === "live" ? "a.rowid_pk > ? AND +a.is_deleted = 0" : "a.rowid_pk > ?";
          fetched = db
            .prepare(
              `SELECT a.rowid_pk, a.uid, a.name, a.ext, a.size, a.width, a.height,
                      a.modification_time, a.is_deleted, a.source_url, aa.annotation
               FROM assets a
               LEFT JOIN asset_annotations aa ON aa.asset_rowid = a.rowid_pk
               WHERE ${whereClause}
               ORDER BY a.rowid_pk ASC
               LIMIT ?`,
            )
            .all(afterRowid, limit + 1) as typeof fetched;
          const hasMore = fetched.length > limit;
          if (hasMore) fetched = fetched.slice(0, limit);
          if (hasMore && fetched.length > 0) {
            nextCursor = { mode: "rowid", rowidPk: Number(fetched[fetched.length - 1]!.rowid_pk) };
          }
        }

        const foldersByAsset = includeFolders ? new Map<number, string[]>() : null;
        const tagsByAsset = includeTags ? new Map<number, string[]>() : null;

        if (fetched.length > 0 && (includeFolders || includeTags)) {
          const rowids = fetched.map((r) => Number(r.rowid_pk));
          const rowidSet = new Set(rowids);
          const minId = rowids[0]!;
          const maxId = rowids[rowids.length - 1]!;
          const useBetween =
            folderIds.length === 0 && scope !== "deleted" && maxId >= minId && maxId - minId <= fetched.length * 4 + 2000;

          if (includeFolders && foldersByAsset) {
            const append = (rows: Array<{ asset_id: number; uid: string }>) => {
              for (const r of rows) {
                if (!rowidSet.has(r.asset_id)) continue;
                let list = foldersByAsset.get(r.asset_id);
                if (!list) {
                  list = [];
                  foldersByAsset.set(r.asset_id, list);
                }
                list.push(r.uid);
              }
            };
            if (useBetween) {
              append(
                db
                  .prepare(
                    `SELECT af.asset_id, f.uid
                     FROM asset_folders af
                     CROSS JOIN folders f ON f.id = af.folder_id
                     WHERE af.asset_id BETWEEN ? AND ?`,
                  )
                  .all(minId, maxId) as Array<{ asset_id: number; uid: string }>,
              );
            } else {
              for (let i = 0; i < rowids.length; i += 500) {
                const slice = rowids.slice(i, i + 500);
                const ph = slice.map(() => "?").join(", ");
                append(
                  db
                    .prepare(
                      `SELECT af.asset_id, f.uid
                       FROM asset_folders af
                       CROSS JOIN folders f ON f.id = af.folder_id
                       WHERE af.asset_id IN (${ph})`,
                    )
                    .all(...slice) as Array<{ asset_id: number; uid: string }>,
                );
              }
            }
          }

          if (includeTags && tagsByAsset) {
            const append = (rows: Array<{ asset_id: number; name: string }>) => {
              for (const r of rows) {
                if (!rowidSet.has(r.asset_id)) continue;
                let list = tagsByAsset.get(r.asset_id);
                if (!list) {
                  list = [];
                  tagsByAsset.set(r.asset_id, list);
                }
                list.push(r.name);
              }
            };
            if (useBetween) {
              append(
                db
                  .prepare(
                    `SELECT atg.asset_id, t.name
                     FROM asset_tags atg
                     CROSS JOIN tags t ON t.id = atg.tag_id
                     WHERE atg.asset_id BETWEEN ? AND ?`,
                  )
                  .all(minId, maxId) as Array<{ asset_id: number; name: string }>,
              );
            } else {
              for (let i = 0; i < rowids.length; i += 500) {
                const slice = rowids.slice(i, i + 500);
                const ph = slice.map(() => "?").join(", ");
                append(
                  db
                    .prepare(
                      `SELECT atg.asset_id, t.name
                       FROM asset_tags atg
                       CROSS JOIN tags t ON t.id = atg.tag_id
                       WHERE atg.asset_id IN (${ph})`,
                    )
                    .all(...slice) as Array<{ asset_id: number; name: string }>,
                );
              }
            }
          }
        }

        const items = fetched.map((row) => ({
          id: row.uid,
          name: row.name,
          ext: row.ext,
          size: Number(row.size ?? 0),
          width: Number(row.width ?? 0),
          height: Number(row.height ?? 0),
          modificationTime: Number(row.modification_time ?? 0),
          isDeleted: row.is_deleted === 1,
          sourceUrl: row.source_url ?? "",
          ...(payload.similarityImages ? { contentHash: row.content_hash, rating: row.star } : {}),
          annotation: row.annotation ?? "",
          ...(includeFolders ? { folderIds: foldersByAsset?.get(row.rowid_pk) ?? [] } : {}),
          ...(includeTags ? { tags: tagsByAsset?.get(row.rowid_pk) ?? [] } : {}),
        }));

        return { items, nextCursor };
      });

      return tx();
    }

    if (msg.op === "debugRawSql" && allowTestSql) {
      const { sql } = msg.payload as { sql: string };
      const res = db.prepare(sql).all();
      return res;
    }

    throw new Error(`Unknown read worker op: ${msg.op}`);
  };
}
