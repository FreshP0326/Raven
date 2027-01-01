import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAuthSessionRoutes } from "../../src/server/lib/auth-routes.js";
import { AuthService, createSessionStorePath } from "../../src/server/lib/auth-service.js";
import { SessionStore } from "../../src/server/lib/session-store.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { classifyMediaType } from "../../src/server/media-types.js";
import { registerVaultHttpServer } from "../../src/server/vault-http-adapter.js";
import { VaultApplicationService } from "../../src/server/vault/index.js";
import {
  folderSql,
  indexedRead,
  QUERY_INDEX_VERSION,
  refreshIndex,
  releaseQueryIndex,
} from "../../src/server/vault/internal/query-index.js";
import { createReadWorkerHandler } from "../../src/server/vault/internal/read-worker-handler.js";
import { initLibrarySchema, SHAPE_CONDITIONS } from "../../src/server/vault/internal/schema.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  releaseQueryIndex();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface HugeVaultInfo {
  root: string;
  vaultDir: string;
  dbPath: string;
  indexPath: string;
  broadFolderUid: string;
  smallFolderUid: string;
  subFolderUid: string;
}

const SHAPE_DIMS: Array<[number, number]> = [
  [1600, 900], // landscape + 16:9
  [900, 1600], // portrait + 9:16
  [1000, 1000], // square
  [2400, 1000], // landscape + panoramic-landscape
  [1000, 2400], // portrait + panoramic-portrait
  [1200, 900], // landscape + 4:3
  [900, 1200], // portrait + 3:4
  [0, 0], // unmeasured
];

function createHugeSyntheticVault(assetCount = 150_000): HugeVaultInfo {
  const root = makeTempDir("raven-10wh-150k-");
  const vaultDir = join(root, "huge.vault");
  const indexDir = join(root, "query-index");
  mkdirSync(join(vaultDir, "objects"), { recursive: true });
  mkdirSync(join(vaultDir, "staging", "quarantine"), { recursive: true });
  mkdirSync(join(vaultDir, "derived", "thumbs"), { recursive: true });
  mkdirSync(join(vaultDir, "derived", "cache"), { recursive: true });
  mkdirSync(join(vaultDir, "tmp"), { recursive: true });
  mkdirSync(join(vaultDir, "exports"), { recursive: true });
  mkdirSync(indexDir, { recursive: true });
  writeFileSync(join(vaultDir, "vault.json"), JSON.stringify({ format: "vault-v1" }, null, 2));

  const dbPath = join(vaultDir, "library.db");
  const indexPath = join(indexDir, "huge.sqlite");
  const broadFolderUid = "folder-broad";
  const smallFolderUid = "folder-small";
  const subFolderUid = "folder-sub";
  const db = new Database(dbPath);
  try {
    initLibrarySchema(db);
    db.pragma("synchronous = OFF");
    db.pragma("foreign_keys = OFF");

    // Temporarily drop hot triggers during bulk seed; stats/usage are set accurately below.
    const triggers = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND (name GLOB 'stats_*' OR name GLOB 'usage_*' OR name = 'note_index_revision')",
      )
      .all() as Array<{ name: string; sql: string }>;
    for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);

    const now = 1_760_000_000_000;
    const blobCount = 5_000;

    db.transaction(() => {
      const insBlob = db.prepare(`
        INSERT INTO blobs(
          id, content_hash, size, detected_mime, canonical_ext, width, height,
          aspect_ratio, ref_count, created_seq, gc_state, created_at, palette_primary_css
        ) VALUES (?, ?, ?, 'image/jpeg', 'jpg', 1000, 1000, 1.0, 30, ?, 'live', ?, '#336699')
      `);
      for (let i = 1; i <= blobCount; i++) {
        insBlob.run(i, i.toString(16).padStart(64, "0"), 1000 + (i % 9000), i, now);
      }

      const insFolder = db.prepare(`
        INSERT INTO folders(id, uid, name, parent_id, depth, order_index, full_path, cover_asset_uid, direct_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `);
      insFolder.run(1, broadFolderUid, "Broad", null, 0, 0, "Broad", 25_000, now);
      insFolder.run(2, smallFolderUid, "Small", null, 0, 1, "Small", 120, now);
      insFolder.run(3, subFolderUid, "Sub", 2, 1, 0, "Small/Sub", 30, now);

      const insTag = db.prepare("INSERT INTO tags(id, name, name_norm, created_at) VALUES (?, ?, ?, ?)");
      insTag.run(1, "source_gelbooru", "source_gelbooru", now);
      insTag.run(2, "#compass", "#compass", now);
      insTag.run(3, "empty_unused", "empty_unused", now);
      for (let t = 0; t < 50; t++) {
        const name = `tag_ab_${t}`;
        insTag.run(10 + t, name, name, now);
      }
      insTag.run(60, "tag_zq_rare", "tag_zq_rare", now);

      const insAsset = db.prepare(`
        INSERT INTO assets(
          rowid_pk, uid, blob_id, name, name_norm, ext, media_type, size, width, height,
          has_thumbnail, source_url, published_at, btime, mtime, modification_time,
          star, random_key, is_deleted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insFts = db.prepare("INSERT INTO assets_fts(rowid, name_norm, annotation_norm) VALUES (?, ?, ?)");
      const insAnn = db.prepare("INSERT INTO asset_annotations(asset_rowid, annotation, annotation_norm) VALUES (?, ?, ?)");
      const insNote = db.prepare("INSERT INTO note_bodies(asset_rowid, body) VALUES (?, ?)");
      const insAf = db.prepare("INSERT INTO asset_folders(asset_id, folder_id) VALUES (?, ?)");
      const insAt = db.prepare("INSERT INTO asset_tags(asset_id, tag_id) VALUES (?, ?)");

      const tagCounts = new Map<number, number>();
      const bumpTag = (tid: number, isDeleted: number) => {
        if (isDeleted === 0) tagCounts.set(tid, (tagCounts.get(tid) ?? 0) + 1);
      };

      const zqNameRows = new Set([1001, 25001, 50001, 75001, 100001, 125001, 149001]);
      const compassRows = new Set([500, 12000, 48000, 99000, 145000]);

      let liveCount = 0;
      let trashCount = 0;

      for (let i = 1; i <= assetCount; i++) {
        const isDeleted = i % 1000 === 0 ? 1 : 0; // 150 trash rows
        if (isDeleted) trashCount++;
        else liveCount++;

        const mod = now + i * 10;
        const btime = now - (assetCount - i) * 5;
        const mtime = mod;
        const randomKey = ((i * 2654435761) >>> 0) % 1_000_000_007;

        let ext = "jpg";
        let mediaType = "image";
        if (i <= 50) {
          ext = "swf";
          mediaType = "other";
        } else if (i % 100 < 60) {
          ext = "jpg";
          mediaType = "image";
        } else if (i % 100 < 80) {
          ext = "png";
          mediaType = "image";
        } else if (i % 100 < 90) {
          ext = "webp";
          mediaType = "image";
        } else if (i % 100 < 96) {
          ext = "psd";
          mediaType = "design";
        } else {
          ext = "mp4";
          mediaType = "video";
        }

        const [width, height] = SHAPE_DIMS[i % SHAPE_DIMS.length]!;
        const star = i % 20 === 0 ? 5 : i % 10 === 0 ? 4 : i % 5 === 0 ? 3 : i % 3 === 0 ? 1 : 0;
        const publishedAt = i % 10 === 0 ? now - (i % 5000) * 1000 : null;
        const size = 10_000 + ((i * 9973) % 5_000_000);

        let name = `item_${i}`;
        if (i % 7 === 0) name = `sample_ab_${i}`;
        if (i % 1000 === 123) name = `photo_8260_${i}`;
        if (zqNameRows.has(i)) name = `rare_zq_${i}`;
        const nameNorm = name.toLowerCase();

        let annNorm = "";
        if (i <= 40 && i % 2 === 0) {
          annNorm = i === 2 ? "special zq annotation" : `note_ab_${i}`;
          insAnn.run(i, annNorm, annNorm);
        }
        if (i <= 15) {
          const body = i === 3 ? "body contains zq token" : i === 5 ? "body contains 8260 code" : `note body ab ${i}`;
          insNote.run(i, body);
        }

        insAsset.run(
          i,
          `u${i}`,
          ((i - 1) % blobCount) + 1,
          name,
          nameNorm,
          ext,
          mediaType,
          size,
          width,
          height,
          publishedAt,
          btime,
          mtime,
          mod,
          star,
          randomKey,
          isDeleted,
          now,
        );
        if (i % 1000 === 123 || i <= 40 || zqNameRows.has(i)) {
          insFts.run(i, nameNorm, annNorm);
        }

        // Folders
        if (i <= 25_000) insAf.run(i, 1);
        if (i > 30_000 && i <= 30_120) insAf.run(i, 2);
        if (i > 30_120 && i <= 30_150) insAf.run(i, 3);

        // Tags: skewed popular source_gelbooru (>35K), common "ab" (>30K), rare #compass (5), rare zq (2)
        if (i % 4 === 0) {
          insAt.run(i, 1);
          bumpTag(1, isDeleted);
        }
        if (compassRows.has(i)) {
          insAt.run(i, 2);
          bumpTag(2, isDeleted);
        }
        if (i % 5 === 0) {
          const tid = 10 + (i % 50);
          insAt.run(i, tid);
          bumpTag(tid, isDeleted);
        }
        if (i === 42 || i === 42_000) {
          insAt.run(i, 60);
          bumpTag(60, isDeleted);
        }
      }

      db.exec(`INSERT INTO creator_feed(asset_id, received, unread)
        SELECT rowid_pk, rowid_pk, rowid_pk IN (1,2,4,1000) FROM assets WHERE rowid_pk <= 10000`);
      db.prepare("DELETE FROM tag_usage").run();
      const insUsage = db.prepare("INSERT INTO tag_usage(tag_id, n) VALUES (?, ?)");
      insUsage.run(1, tagCounts.get(1) ?? 0);
      insUsage.run(2, tagCounts.get(2) ?? 0);
      insUsage.run(3, 0);
      for (let t = 0; t < 50; t++) insUsage.run(10 + t, tagCounts.get(10 + t) ?? 0);
      insUsage.run(60, tagCounts.get(60) ?? 0);

      const nonZeroTags = [...tagCounts.values()].filter((n) => n > 0).length;
      db.prepare("UPDATE library_stats SET ready = 1, total = ?, trash = ?, blobs = ?, tag_count = ?, tags_ready = 1 WHERE id = 1").run(
        liveCount,
        trashCount,
        blobCount,
        nonZeroTags,
      );
      db.prepare("UPDATE meta SET value = '1' WHERE key = 'content_revision'").run();
      db.prepare("UPDATE meta SET value = '1' WHERE key = 'folder_revision'").run();
    })();

    // Restore triggers and simulate stale sqlite_stat1 (missing idx_assets_published) like Eagle.vault.
    for (const t of triggers) db.exec(t.sql);
    db.exec("ANALYZE;");
    db.exec("DELETE FROM sqlite_stat1 WHERE idx = 'idx_assets_published'");
    db.exec("DELETE FROM sqlite_stat1 WHERE idx IN ('idx_assets_ext_mod', 'idx_assets_media_type_mod', 'idx_assets_star_pk', 'idx_tag_usage_n')");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }

  return { root, vaultDir, dbPath, indexPath, broadFolderUid, smallFolderUid, subFolderUid };
}

function makeDirectHandler(db: Database.Database, indexPath: string | undefined) {
  return createReadWorkerHandler(db, indexPath, {
    indexedRead,
    refreshIndex,
    releaseQueryIndex,
    folderSql,
    listCreators: () => [],
    creatorDetail: () => {
      throw new Error("unused");
    },
    readCreatorAvatarBlobFromDb: () => null,
    resolveCreatorAvatarFromDb: () => ({ avatar: null }),
    parseSocialAvatarUrl: () => null,
    resolveMediaAccess: () => ({ allowed: false, reason: "unused" }),
    scanAnchor: () => null,
    classifyMediaType,
  });
}

function naiveReferenceUids(
  db: Database.Database,
  opts: {
    terms?: string[];
    excludedTerms?: string[];
    tag?: string;
    ext?: string;
    mediaType?: string;
    minStar?: number;
    folderUid?: string;
    includeSubfolders?: boolean;
    isDeleted?: boolean;
    sort?: string;
    sortOrder?: "asc" | "desc";
    limit?: number;
  },
): string[] {
  const isDeleted = opts.isDeleted ? 1 : 0;
  const where: string[] = ["a.is_deleted = ?"];
  const params: unknown[] = [isDeleted];

  if (opts.folderUid) {
    if (opts.includeSubfolders) {
      where.push(`a.rowid_pk IN (
        WITH RECURSIVE sub(id) AS (
          SELECT id FROM folders WHERE uid = ?
          UNION ALL SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
        )
        SELECT af.asset_id FROM asset_folders af WHERE af.folder_id IN (SELECT id FROM sub)
      )`);
    } else {
      where.push("a.rowid_pk IN (SELECT af.asset_id FROM asset_folders af JOIN folders f ON f.id = af.folder_id WHERE f.uid = ?)");
    }
    params.push(opts.folderUid);
  }
  if (opts.tag) {
    where.push("a.rowid_pk IN (SELECT atg.asset_id FROM asset_tags atg JOIN tags tg ON tg.id = atg.tag_id WHERE tg.name_norm = ?)");
    params.push(opts.tag.toLowerCase());
  }
  if (opts.ext) {
    where.push("a.ext = ?");
    params.push(opts.ext.toLowerCase());
  }
  if (opts.mediaType) {
    where.push("a.media_type = ?");
    params.push(opts.mediaType);
  }
  if (opts.minStar !== undefined) {
    where.push("a.star >= ?");
    params.push(opts.minStar);
  }
  const termMatch = (term: string) => {
    const norm = term.normalize("NFKC").toLowerCase();
    const like = `%${norm.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
    if (Array.from(norm).length >= 3) {
      params.push(`"${norm.replace(/"/g, '""')}"`, like, norm);
      return `(
        a.rowid_pk IN (SELECT rowid FROM assets_fts WHERE assets_fts MATCH ?)
        OR a.rowid_pk IN (SELECT atg.asset_id FROM asset_tags atg JOIN tags tg ON tg.id = atg.tag_id WHERE tg.name_norm LIKE ? ESCAPE '\\')
        OR a.rowid_pk IN (SELECT asset_rowid FROM note_bodies WHERE instr(body, ?) > 0)
      )`;
    }
    params.push(norm, like, norm, norm);
    return `(
      instr(a.name_norm, ?) > 0
      OR a.rowid_pk IN (SELECT atg.asset_id FROM asset_tags atg JOIN tags tg ON tg.id = atg.tag_id WHERE tg.name_norm LIKE ? ESCAPE '\\')
      OR a.rowid_pk IN (SELECT asset_rowid FROM asset_annotations WHERE instr(annotation_norm, ?) > 0)
      OR a.rowid_pk IN (SELECT asset_rowid FROM note_bodies WHERE instr(body, ?) > 0)
    )`;
  };
  for (const term of opts.terms ?? []) where.push(termMatch(term));
  for (const neg of opts.excludedTerms ?? []) where.push(`NOT ${termMatch(neg)}`);

  const sort = opts.sort ?? "updated";
  const dir = opts.sortOrder === "asc" ? "ASC" : opts.sortOrder === "desc" ? "DESC" : sort === "name" || sort === "ext" ? "ASC" : "DESC";
  const orderBy =
    sort === "published" ? `a.published_at ${dir} NULLS LAST, a.rowid_pk ${dir}`
    : sort === "btime" ? `a.btime ${dir}, a.rowid_pk ${dir}`
    : sort === "name" ? `a.name COLLATE NOCASE ${dir}, a.rowid_pk ${dir}`
    : sort === "size" ? `a.size ${dir}, a.rowid_pk ${dir}`
    : sort === "rating" ? `a.star ${dir}, a.rowid_pk ${dir}`
    : sort === "ext" ? `a.ext ${dir}, a.rowid_pk ${dir}`
    : `a.modification_time ${dir}, a.rowid_pk ${dir}`;

  const rows = db
    .prepare(`SELECT a.uid FROM assets a WHERE ${where.join(" AND ")} ORDER BY ${orderBy} LIMIT ?`)
    .pluck()
    .all(...params, opts.limit ?? 60) as string[];
  return rows;
}

describe("10WH PR2: search planner, deferred blob joins, query-index v2, and shape counts", () => {
  it("matches ground-truth oracle, verifies EQP & v2 query-index, and measures 150K+ Vault timings", async () => {
    const info = createHugeSyntheticVault(150_000);
    let db: Database.Database | null = new Database(info.dbPath, { readonly: true });
    try {
      // Build v2 query-index (refreshIndex writes .building; caller publishes it)
      const buildStart = performance.now();
      expect(refreshIndex(db, info.indexPath)).toBe("built");
      renameSync(`${info.indexPath}.building`, info.indexPath);
      const buildMs = Number((performance.now() - buildStart).toFixed(1));
      expect(refreshIndex(db, info.indexPath)).toBe("current");

      // Inspect v2 query-index schema, indexes, ANALYZE, and shape_counts
      const qi = new Database(info.indexPath, { readonly: true });
      try {
        expect(qi.pragma("user_version", { simple: true })).toBe(QUERY_INDEX_VERSION);
        const cols = qi.prepare("PRAGMA table_info(assets)").all() as Array<{ name: string }>;
        expect(cols.some((c) => c.name === "published_at")).toBe(true);
        const idxNames = new Set(
          qi.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all() as string[],
        );
        for (const required of [
          "idx_assets_uid",
          "idx_assets_mod",
          "idx_assets_random",
          "idx_assets_name",
          "idx_assets_live_name",
          "idx_assets_blob",
          "idx_assets_media_type",
          "idx_assets_media_type_mod",
          "idx_assets_ext",
          "idx_assets_ext_mod",
          "idx_assets_star",
          "idx_assets_star_pk",
          "idx_assets_size",
          "idx_assets_btime",
          "idx_assets_dims",
          "idx_assets_published",
          "idx_at_tag",
          "idx_tag_usage_n",
        ]) {
          expect(idxNames.has(required), `missing index ${required}`).toBe(true);
        }
        const statCount = Number(qi.prepare("SELECT count(*) FROM sqlite_stat1").pluck().get());
        expect(statCount).toBeGreaterThan(0);
        const shapeRows = qi.prepare("SELECT * FROM shape_counts ORDER BY is_deleted").all() as Array<Record<string, number>>;
        expect(shapeRows).toHaveLength(2);
        expect(shapeRows[0]!.is_deleted).toBe(0);
        expect(shapeRows[1]!.is_deleted).toBe(1);
      } finally {
        qi.close();
      }

      // Equivalence oracle across direct library.db AND v2 query-index.sqlite
      const directHandler = makeDirectHandler(db, undefined);
      const indexedHandler = makeDirectHandler(db, info.indexPath);

      const oracleCases: Array<{ label: string; payload: Record<string, unknown> }> = [
        { label: "q=ab", payload: { terms: ["ab"], limit: 60 } },
        { label: "q=zq", payload: { terms: ["zq"], limit: 60 } },
        { label: "q=8260", payload: { terms: ["8260"], limit: 60 } },
        { label: "q=xyz99", payload: { terms: ["xyz99"], limit: 60 } },
        { label: "terms=[ab,8260]", payload: { terms: ["ab", "8260"], limit: 60 } },
        { label: "excluded=ab", payload: { excludedTerms: ["ab"], limit: 60 } },
        { label: "excluded=8260", payload: { excludedTerms: ["8260"], limit: 60 } },
        { label: "ext=jpg newest", payload: { ext: "jpg", limit: 60 } },
        { label: "ext=swf newest", payload: { ext: "swf", limit: 60 } },
        { label: "mediaType=video", payload: { mediaType: "video", limit: 60 } },
        { label: "tag=source_gelbooru", payload: { tag: "source_gelbooru", limit: 60 } },
        { label: "tag=#compass", payload: { tag: "#compass", limit: 60 } },
        { label: "tag=empty_unused", payload: { tag: "empty_unused", limit: 60 } },
        { label: "sort=published DESC", payload: { sort: "published", sortOrder: "desc", limit: 60 } },
        { label: "sort=published ASC", payload: { sort: "published", sortOrder: "asc", limit: 60 } },
        { label: "sort=rating DESC", payload: { sort: "rating", sortOrder: "desc", limit: 60 } },
        { label: "sort=ext ASC", payload: { sort: "ext", sortOrder: "asc", limit: 60 } },
        { label: "sort=ext DESC", payload: { sort: "ext", sortOrder: "desc", limit: 60 } },
        { label: "sort=name ASC", payload: { sort: "name", sortOrder: "asc", limit: 60 } },
        { label: "sort=size DESC", payload: { sort: "size", sortOrder: "desc", limit: 60 } },
        { label: "sort=btime DESC", payload: { sort: "btime", sortOrder: "desc", limit: 60 } },
        { label: "small folder", payload: { folderUid: info.smallFolderUid, includeSubfolders: false, limit: 60 } },
        { label: "small folder+sub", payload: { folderUid: info.smallFolderUid, includeSubfolders: true, limit: 60 } },
        { label: "broad folder", payload: { folderUid: info.broadFolderUid, includeSubfolders: false, limit: 60 } },
        {
          label: "combined popTag+ext+star",
          payload: { tag: "source_gelbooru", ext: "jpg", minStar: 3, limit: 60 },
        },
        { label: "trash list", payload: { isDeleted: true, limit: 60 } },
      ];

      const timings: Record<string, { directMs: number; indexedMs: number }> = {};
      for (const tc of oracleCases) {
        const expected = naiveReferenceUids(db, tc.payload as Parameters<typeof naiveReferenceUids>[1]);
        const t0 = performance.now();
        const directRes = directHandler({ id: 1, op: "search", payload: tc.payload }) as {
          items: Array<{ uid: string }>;
          nextCursor: { sortValue: string | number; rowidPk: number } | null;
        };
        const directMs = Number((performance.now() - t0).toFixed(2));

        const t1 = performance.now();
        const indexedRes = indexedHandler({ id: 2, op: "search", payload: tc.payload }) as {
          items: Array<{ uid: string }>;
          nextCursor: { sortValue: string | number; rowidPk: number } | null;
        };
        const indexedMs = Number((performance.now() - t1).toFixed(2));

        expect(directRes.items.map((r) => r.uid), `direct mismatch for ${tc.label}`).toEqual(expected);
        expect(indexedRes.items.map((r) => r.uid), `indexed mismatch for ${tc.label}`).toEqual(expected);
        timings[tc.label] = { directMs, indexedMs };
      }

      // Verify sort=published pagination crossing dated -> undated boundary
      const pubAll = naiveReferenceUids(db, { sort: "published", sortOrder: "desc", limit: 16_000 });
      const pubP1 = indexedHandler({ id: 10, op: "search", payload: { sort: "published", limit: 100 } }) as {
        items: Array<{ uid: string }>;
        nextCursor: { sortValue: string | number; rowidPk: number } | null;
      };
      expect(pubP1.nextCursor).toBeTruthy();
      const pubP2 = indexedHandler({
        id: 11,
        op: "search",
        payload: { sort: "published", limit: 100, cursor: { sortValue: "undated", rowidPk: 150_000 } },
      }) as { items: Array<{ uid: string }> };
      const firstUndatedIdx = 14_850;
      expect(pubP2.items.map((r) => r.uid)).toEqual(pubAll.slice(firstUndatedIdx, firstUndatedIdx + 100));

      // Verify sort=random wraps seamlessly across seed boundary
      const randP1 = indexedHandler({
        id: 12,
        op: "search",
        payload: { sort: "random", randomSeed: 999_999_000, limit: 60 },
      }) as { items: Array<{ uid: string }>; nextCursor: { sortValue: number; rowidPk: number; segment: 0 | 1 } | null };
      expect(randP1.items).toHaveLength(60);
      expect(randP1.nextCursor).toBeTruthy();
      const randP2 = indexedHandler({
        id: 13,
        op: "search",
        payload: { sort: "random", randomSeed: 999_999_000, limit: 60, cursor: randP1.nextCursor },
      }) as { items: Array<{ uid: string }> };
      expect(randP2.items).toHaveLength(60);
      expect(new Set([...randP1.items, ...randP2.items].map((r) => r.uid)).size).toBe(120);

      // Verify shape counts oracle (global live, global trash, folder, subfolder)
      const shapeFields = Object.entries(SHAPE_CONDITIONS)
        .map(([key, sql]) => `count(*) FILTER (WHERE ${sql}) AS "${key}"`)
        .join(",");
      const expectedLiveShapes = db
        .prepare(`SELECT ${shapeFields} FROM assets a WHERE a.is_deleted = 0 AND a.width > 0 AND a.height > 0`)
        .get();
      const expectedTrashShapes = db
        .prepare(`SELECT ${shapeFields} FROM assets a WHERE a.is_deleted = 1 AND a.width > 0 AND a.height > 0`)
        .get();
      const expectedSmallShapes = db
        .prepare(
          `SELECT ${shapeFields} FROM assets a
           WHERE a.is_deleted = 0 AND a.width > 0 AND a.height > 0
             AND a.rowid_pk IN (SELECT af.asset_id FROM asset_folders af JOIN folders f ON f.id = af.folder_id WHERE f.uid = ?)`,
        )
        .get(info.smallFolderUid);

      const tSL = performance.now();
      const gotLiveShapes = indexedHandler({ id: 20, op: "getShapeCounts", payload: {} });
      const shapeLiveMs = Number((performance.now() - tSL).toFixed(2));
      expect(gotLiveShapes).toEqual(expectedLiveShapes);
      expect(directHandler({ id: 21, op: "getShapeCounts", payload: {} })).toEqual(expectedLiveShapes);
      expect(indexedHandler({ id: 22, op: "getShapeCounts", payload: { isDeleted: true } })).toEqual(expectedTrashShapes);
      expect(
        indexedHandler({ id: 23, op: "getShapeCounts", payload: { folderUid: info.smallFolderUid } }),
      ).toEqual(expectedSmallShapes);

      // Verify EXPLAIN QUERY PLAN invariants on v2 query-index
      const captureEqp = (targetDb: Database.Database, payload: Record<string, unknown>) => {
        const origPrepare = targetDb.prepare.bind(targetDb);
        const plans: string[][] = [];
        (targetDb as unknown as Record<string, unknown>).prepare = (sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.includes("picked AS MATERIALIZED")) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = (...args: unknown[]) => {
              plans.push(
                origPrepare("EXPLAIN QUERY PLAN " + sql)
                  .all(...args)
                  .map((r) => (r as { detail: string }).detail),
              );
              return origAll(...args);
            };
          }
          return stmt;
        };
        try {
          createReadWorkerHandler(db, info.indexPath, {
            indexedRead: (_src, _path, query) => query(targetDb, true),
            refreshIndex,
            releaseQueryIndex,
            folderSql,
            listCreators: () => [],
            creatorDetail: () => {
              throw new Error("unused");
            },
            readCreatorAvatarBlobFromDb: () => null,
            resolveCreatorAvatarFromDb: () => ({ avatar: null }),
            parseSocialAvatarUrl: () => null,
            resolveMediaAccess: () => ({ allowed: false, reason: "unused" }),
            scanAnchor: () => null,
            classifyMediaType,
          })({ id: 99, op: "search", payload });
        } finally {
          (targetDb as unknown as Record<string, unknown>).prepare = origPrepare;
        }
        return plans[0] ?? [];
      };

      // Only u1 falls above the seed. Wrap to u2, then resume at u4, skipping read and deleted rows.
      const unread = { creatorScope: "unread", sort: "random", randomSeed: 500_000_000, limit: 2 };
      const unreadPlan = captureEqp(db, unread).join(" | ");
      expect(unreadPlan).toContain("creator_feed_unread");
      expect(unreadPlan).not.toContain("idx_assets_random");
      const first = directHandler({ id: 14, op: "search", payload: unread }) as typeof randP1;
      expect(first.items.map(row => row.uid)).toEqual(["u1", "u2"]);
      expect(first.nextCursor?.segment).toBe(1);
      const last = directHandler({ id: 15, op: "search", payload: { ...unread, cursor: first.nextCursor } }) as typeof randP1;
      expect(last.items.map(row => row.uid)).toEqual(["u4"]);
      expect(last.nextCursor).toBeNull();

      const qiPlan = new Database(info.indexPath, { readonly: true });
      try {
        const ftsEqp = captureEqp(qiPlan, { terms: ["8260"], limit: 60 }).join(" | ");
        expect(ftsEqp).toContain("MATERIALIZE _t0");
        expect(ftsEqp).toContain("idx_at_tag");
        expect(ftsEqp).not.toContain("idx_assets_published");
        expect(ftsEqp).not.toContain("BLOOM FILTER");
        expect(ftsEqp).toContain("SCAN picked");

        const extEqp = captureEqp(qiPlan, { ext: "jpg", limit: 60 }).join(" | ");
        expect(extEqp).toContain("idx_assets_ext_mod");
        expect(extEqp).toContain("SCAN picked");

        const mtEqp = captureEqp(qiPlan, { mediaType: "video", limit: 60 }).join(" | ");
        expect(mtEqp).toContain("idx_assets_media_type_mod");

        const pickedPlan = (eqp: string) => eqp.split(" | SCAN picked")[0] ?? eqp;

        const ratingEqp = captureEqp(qiPlan, { sort: "rating", limit: 60 }).join(" | ");
        expect(ratingEqp).toContain("idx_assets_star_pk");
        expect(pickedPlan(ratingEqp)).not.toContain("USE TEMP B-TREE FOR ORDER BY");

        const sortExtEqp = captureEqp(qiPlan, { sort: "ext", limit: 60 }).join(" | ");
        expect(sortExtEqp).toContain("idx_assets_ext");
        expect(pickedPlan(sortExtEqp)).not.toContain("USE TEMP B-TREE FOR ORDER BY");

        const popTagEqp = captureEqp(qiPlan, { tag: "source_gelbooru", limit: 60 }).join(" | ");
        expect(popTagEqp).toContain("idx_assets_mod");
        expect(popTagEqp).toContain("EXISTS");

        const rareTagEqp = captureEqp(qiPlan, { tag: "#compass", limit: 60 }).join(" | ");
        expect(rareTagEqp).toContain("MATERIALIZE _tag_hits");
        expect(rareTagEqp).toContain("idx_at_tag");
      } finally {
        qiPlan.close();
      }

      // Close the read-only oracle handle before mounting/ejecting Vault so Windows releases library.db-shm.
      db.close();
      db = null;

      // Verify old-device concurrency (readPoolSize: 1, subprocess mode)
      const vault = new VaultApplicationService({
        backupsParentDir: join(info.root, "backups"),
        queryIndexDir: join(info.root, "qi-svc"),
        readPoolSize: 1,
        inlineReads: false,
        bypassFreeSpaceCheck: true,
      });
      await vault.mount(info.vaultDir);
      try {
        const concurrent = await Promise.all([
          vault.searchAssets({ terms: ["ab"], limit: 60 }),
          vault.searchAssets({ terms: ["8260"], limit: 60 }),
          vault.searchAssets({ ext: "jpg", limit: 60 }),
          vault.searchAssets({ tag: "source_gelbooru", limit: 60 }),
          vault.searchAssets({ sort: "published", limit: 60 }),
          vault.getShapeCounts({}),
        ]);
        expect(concurrent[0].items).toHaveLength(60);
        expect(concurrent[1].items).toHaveLength(60);
        expect(concurrent[2].items).toHaveLength(60);
        expect(concurrent[3].items).toHaveLength(60);
        expect(concurrent[4].items).toHaveLength(60);
        expect(concurrent[5]).toEqual(expectedLiveShapes);
      } finally {
        await vault.safeEject();
      }

      console.log(JSON.stringify({ buildMs, shapeLiveMs, timings }));
    } finally {
      db?.close();
    }
  }, 120_000);

  it("serves HTTP ETag/304 & LRU cache for /api/items/shapes and supports sort=published", async () => {
    const root = makeTempDir("raven-10wh-http-");
    const dataDir = join(root, "appdata");
    const eagleDir = join(root, "legacy.library");
    const vaultDir = join(root, "http.vault");
    mkdirSync(join(eagleDir, "images"), { recursive: true });
    writeFileSync(join(eagleDir, "metadata.json"), JSON.stringify({ folders: [] }));
    writeFileSync(join(eagleDir, "mtime.json"), JSON.stringify({ all: 0 }));

    const profiles = new LibraryProfileStore(dataDir, eagleDir);
    const vaultProfile = await profiles.createVault(vaultDir, "HTTP Perf Vault");
    await profiles.activate(vaultProfile.id);

    const engineManager = new LibraryEngineManager(profiles, dataDir, {
      readPoolSize: 1,
      bypassFreeSpaceCheck: true,
    });
    expect((await engineManager.tryMountActiveOnStartup()).ok).toBe(true);

    const app = Fastify();
    await app.register(cookie);
    const store = new SessionStore(createSessionStorePath(dataDir), 3600);
    const authService = new AuthService(store, "unit-test-secret-key-32-chars-minimum!", false);
    const routes = registerAuthSessionRoutes(app, authService);
    app.addHook("onClose", () => store.close());

    registerVaultHttpServer(app, profiles, engineManager, {
      adminPassword: "pw",
      guestPassword: "",
      sessionSecret: "unit-test-secret-key-32-chars-minimum!",
      sessionTtlSeconds: 3600,
      secureCookies: false,
      eagleApiUrl: "http://127.0.0.1:0",
      authService,
      getAuthSession: routes.getSession,
      setAuthCookie: routes.setCookie,
    });

    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(4177);
      const baseUrl = `http://127.0.0.1:${port}`;

      const vault = engineManager.getVaultService()!;
      const sample = join(root, "sample.bin");
      writeFileSync(sample, "shape-test");
      const a1 = await vault.importFile({ sourcePath: sample, name: "land", ext: "jpg", width: 1600, height: 900 });
      const a2 = await vault.importFile({ sourcePath: sample, name: "sq", ext: "png", width: 500, height: 500 });

      // Set distinct published_at values to verify /api/items?sort=published
      const writer = (vault as unknown as {
        writer: { execute<T>(fn: (db: Database.Database) => T, opts: { priority: string; label: string }): Promise<T> };
      }).writer;
      await writer.execute(
        (db) => {
          db.prepare("UPDATE assets SET published_at = 1000 WHERE uid = ?").run(a1.assetUid);
          db.prepare("UPDATE assets SET published_at = 2000 WHERE uid = ?").run(a2.assetUid);
        },
        { priority: "P1", label: "set-published-at" },
      );

      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "admin", password: "pw" }),
      });
      expect(loginRes.status).toBe(200);
      const cookieHeader = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookieHeader).toContain("raven_session=");

      const pubRes = await fetch(`${baseUrl}/api/items?sort=published&limit=10`, {
        headers: { cookie: cookieHeader },
      });
      expect(pubRes.status).toBe(200);
      const pubJson = (await pubRes.json()) as { items: Array<{ id: string }> };
      expect(pubJson.items.map((i) => i.id)).toEqual([a2.assetUid, a1.assetUid]);

      const shapeSpy = vi.spyOn(vault, "getShapeCounts");
      const r1 = await fetch(`${baseUrl}/api/items/shapes`, { headers: { cookie: cookieHeader } });
      expect(r1.status).toBe(200);
      const etag = r1.headers.get("etag");
      expect(etag).toMatch(/^W\/"/);
      expect(r1.headers.get("cache-control")).toBe("private, no-cache");
      expect((await r1.json()).counts).toMatchObject({ landscape: 1, square: 1 });
      expect(shapeSpy).toHaveBeenCalledTimes(1);

      // Slow-network conditional revalidation -> 304 without calling vault.getShapeCounts
      const r304 = await fetch(`${baseUrl}/api/items/shapes`, {
        headers: { cookie: cookieHeader, "if-none-match": etag! },
      });
      expect(r304.status).toBe(304);
      expect(shapeSpy).toHaveBeenCalledTimes(1);

      // Non-conditional repeat -> hits LRU cache (no extra readPool call)
      const readPool = (vault as unknown as { readPool: { getShapeCounts: (...args: unknown[]) => Promise<Record<string, number>> } }).readPool;
      const poolSpy = vi.spyOn(readPool, "getShapeCounts");
      const rCached = await fetch(`${baseUrl}/api/items/shapes`, { headers: { cookie: cookieHeader } });
      expect(rCached.status).toBe(200);
      expect(rCached.headers.get("etag")).toBe(etag);
      expect((await rCached.json()).counts).toMatchObject({ landscape: 1, square: 1 });
      expect(poolSpy).not.toHaveBeenCalled();

      // Mutation invalidates both LRU cache and ETag
      await vault.mutateAssets({ op: "softDelete", assetUids: [a2.assetUid] });
      const rAfter = await fetch(`${baseUrl}/api/items/shapes`, {
        headers: { cookie: cookieHeader, "if-none-match": etag! },
      });
      expect(rAfter.status).toBe(200);
      expect(rAfter.headers.get("etag")).not.toBe(etag);
      expect((await rAfter.json()).counts).toMatchObject({ landscape: 1, square: 0 });
      expect(poolSpy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      await engineManager.safeEjectIfVault();
    }
  }, 30_000);

  it("handles v1 cache upgrade, corrupt cache fallback, and clean abort mid-rebuild", async () => {
    const root = makeTempDir("raven-10wh-recovery-");
    const vaultDir = join(root, "rec.vault");
    const queryIndexDir = join(root, "qi");
    const vault = new VaultApplicationService({
      backupsParentDir: join(root, "backups"),
      queryIndexDir,
      readPoolSize: 1,
      inlineReads: false,
      bypassFreeSpaceCheck: true,
    });
    try {
      await vault.mount(vaultDir);
      const src = join(root, "f.bin");
      writeFileSync(src, "abc");
      const item = await vault.importFile({ sourcePath: src, name: "alpha", ext: "jpg", width: 800, height: 600 });

      // Build valid v2 index first to discover its hashed filename
      expect(await vault.refreshQueryIndex()).toBe("built");
      const indexFile = join(queryIndexDir, readdirSync(queryIndexDir).find((f) => f.endsWith(".sqlite"))!);

      // Downgrade cache file to v1 (missing published_at & shape_counts)
      const v1 = new Database(indexFile);
      try {
        v1.exec("DROP TABLE IF EXISTS shape_counts; PRAGMA user_version = 1;");
      } finally {
        v1.close();
      }
      expect((await vault.searchAssets({ sort: "published" })).items[0]?.uid).toBe(item.assetUid);
      expect(await vault.getShapeCounts({})).toMatchObject({ landscape: 1 });
      expect(await vault.refreshQueryIndex()).toBe("built");
      const v2 = new Database(indexFile, { readonly: true });
      try {
        expect(v2.pragma("user_version", { simple: true })).toBe(QUERY_INDEX_VERSION);
      } finally {
        v2.close();
      }

      // Corrupt cache file completely -> falls back & rebuilds cleanly
      writeFileSync(indexFile, "NOT_A_VALID_SQLITE_FILE");
      expect((await vault.searchAssets({ sort: "published" })).items[0]?.uid).toBe(item.assetUid);
      expect(await vault.getShapeCounts({})).toMatchObject({ landscape: 1 });
      expect(await vault.refreshQueryIndex()).toBe("built");

      // Abort mid-rebuild by shutting down immediately after starting refreshQueryIndex
      rmSync(indexFile, { force: true });
      const rebuildPromise = vault.refreshQueryIndex().catch(() => "aborted");
      await vault.safeEject();
      await rebuildPromise;
      expect(existsSync(`${indexFile}.building`)).toBe(false);

      // Remount and rebuild cleanly
      await vault.mount(vaultDir);
      expect(await vault.refreshQueryIndex()).toBe("built");
      expect((await vault.searchAssets({ sort: "published" })).items[0]?.uid).toBe(item.assetUid);
    } finally {
      if (vault.getHealth().lifecycleState === "RUNNING") await vault.safeEject();
    }
  }, 30_000);
});
