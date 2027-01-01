import type { AvatarAccount, AvatarPolicy, AvatarSite, CreatorAvatarRef } from "../../avatar-sites.js";
import type { Provider, Subscription } from "../../subscription.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

// Loaded dynamically because read-worker-process.ts runs creators.ts directly under Node 24 type stripping.
const subSuffix = import.meta.url.endsWith(".ts") ? "ts" : "js";
const { gallerySiteForUrl, isUnsupportedSyncUrl, normalizeProviderSource, sites, UNSUPPORTED_SYNC_MESSAGE }: typeof import("../../subscription.js") =
  await import(`../../subscription.${subSuffix}`);

type Db = Database.Database;

const AVATAR_SITE_ORDER: readonly AvatarSite[] = ["pixiv", "x", "fanbox", "bluesky", "misskey", "mastodon", "tumblr"];
const AVATAR_SITE_SET = new Set<string>(AVATAR_SITE_ORDER);

function normalizePolicy(value: unknown): AvatarPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { autoFetchOnImport: true, order: [...AVATAR_SITE_ORDER] };
  }
  const rec = value as Record<string, unknown>;
  const autoFetchOnImport = typeof rec.autoFetchOnImport === "boolean" ? rec.autoFetchOnImport : true;
  const order = Array.isArray(rec.order)
    ? [...new Set(rec.order.filter((item): item is AvatarSite => typeof item === "string" && AVATAR_SITE_SET.has(item)))]
    : [];
  return { autoFetchOnImport, order: order.length > 0 ? order : [...AVATAR_SITE_ORDER] };
}

function siteRank(order: readonly AvatarSite[], site: AvatarSite): number {
  const idx = order.indexOf(site);
  if (idx >= 0) return idx;
  const fallbackIdx = AVATAR_SITE_ORDER.indexOf(site);
  return order.length + (fallbackIdx >= 0 ? fallbackIdx : AVATAR_SITE_ORDER.length);
}

export type AvatarSelection =
  | { mode: "site"; site: AvatarSite; account: string }
  | { mode: "asset"; assetUid: string }
  | null;

export type AvatarItem = {
  site: AvatarSite;
  account: string;
  profileUrl: string;
  sourceUrl: string;
  hash: string | null;
  status: "ready" | "missing" | "error";
  error: string;
  fetchedAt: number;
};

export function avatarPolicyFromDb(db: Db): AvatarPolicy {
  const raw = db.prepare("SELECT json_extract(value,'$.avatar') FROM meta WHERE key='creator_sync_policy'").pluck().get();
  if (typeof raw !== "string") return normalizePolicy(undefined);
  try {
    return normalizePolicy(JSON.parse(raw));
  } catch {
    return normalizePolicy(undefined);
  }
}

export function resolveCreatorAvatarFromDb(
  db: Db,
  creatorId: string,
  opts?: { includeAssetFallback?: boolean },
): { avatar: CreatorAvatarRef | null; customAvatar: boolean; selection: AvatarSelection } {
  const socialPin = db
    .prepare(
      `SELECT a.site, a.account, a.image_hash AS hash, a.fetched_at AS fetchedAt
       FROM creator_avatar_selection s
       JOIN creator_avatars a
         ON a.creator_id=s.creator_id AND a.site=s.site AND a.account=s.account
       WHERE s.creator_id=? AND a.status='ready' AND a.image_hash IS NOT NULL`,
    )
    .get(creatorId) as { site: AvatarSite; account: string; hash: string; fetchedAt: number } | undefined;

  if (socialPin) {
    return {
      avatar: { kind: "social", hash: socialPin.hash, site: socialPin.site, account: socialPin.account, fetchedAt: socialPin.fetchedAt },
      customAvatar: true,
      selection: { mode: "site", site: socialPin.site, account: socialPin.account },
    };
  }

  const assetPin = db
    .prepare(
      `SELECT a.uid AS id, a.name, a.ext, a.modification_time AS modificationTime
       FROM creator_profile_images p
       JOIN assets a ON a.rowid_pk=p.asset_id
       WHERE p.creator_id=? AND p.slot='avatar' AND a.is_deleted=0 AND a.media_type IN ('image','animation')`,
    )
    .get(creatorId) as { id: string; name: string; ext: string; modificationTime: number } | undefined;

  if (assetPin) {
    return { avatar: { kind: "asset", ...assetPin }, customAvatar: true, selection: { mode: "asset", assetUid: assetPin.id } };
  }

  const policy = avatarPolicyFromDb(db);
  const readyRows = db
    .prepare(
      `SELECT site, account, image_hash AS hash, fetched_at AS fetchedAt
       FROM creator_avatars
       WHERE creator_id=? AND status='ready' AND image_hash IS NOT NULL`,
    )
    .all(creatorId) as { site: AvatarSite; account: string; hash: string; fetchedAt: number }[];

  const eligible = readyRows
    .filter((row) => policy.order.includes(row.site))
    .sort((a, b) => {
      const rankDiff = siteRank(policy.order, a.site) - siteRank(policy.order, b.site);
      if (rankDiff !== 0) return rankDiff;
      if (b.fetchedAt !== a.fetchedAt) return b.fetchedAt - a.fetchedAt;
      return a.account.localeCompare(b.account);
    });

  if (eligible[0]) {
    const pick = eligible[0];
    return {
      avatar: { kind: "social", hash: pick.hash, site: pick.site, account: pick.account, fetchedAt: pick.fetchedAt },
      customAvatar: false,
      selection: null,
    };
  }

  if (opts?.includeAssetFallback !== false) {
    const fallback = db
      .prepare(
        `SELECT a.uid AS id, a.name, a.ext, a.modification_time AS modificationTime
         FROM asset_creators ac
         JOIN assets a ON a.rowid_pk=ac.asset_id
         WHERE ac.creator_id=? AND a.is_deleted=0 AND a.media_type IN ('image','animation')
         ORDER BY ac.asset_id DESC LIMIT 1`,
      )
      .get(creatorId) as { id: string; name: string; ext: string; modificationTime: number } | undefined;
    if (fallback) {
      return { avatar: { kind: "asset", ...fallback }, customAvatar: false, selection: null };
    }
  }

  return { avatar: null, customAvatar: false, selection: null };
}

export function resolveAllCreatorAvatarsFromDb(db: Db): Map<string, CreatorAvatarRef> {
  const result = new Map<string, CreatorAvatarRef>();
  const policy = avatarPolicyFromDb(db);
  const orderSet = new Set<AvatarSite>(policy.order);

  const socialPins = db
    .prepare(
      `SELECT s.creator_id AS creatorId, a.site, a.account, a.image_hash AS hash, a.fetched_at AS fetchedAt
       FROM creator_avatar_selection s
       JOIN creator_avatars a
         ON a.creator_id=s.creator_id AND a.site=s.site AND a.account=s.account
       WHERE a.status='ready' AND a.image_hash IS NOT NULL`,
    )
    .all() as { creatorId: string; site: AvatarSite; account: string; hash: string; fetchedAt: number }[];
  for (const row of socialPins) {
    result.set(row.creatorId, { kind: "social", hash: row.hash, site: row.site, account: row.account, fetchedAt: row.fetchedAt });
  }

  const assetPins = db
    .prepare(
      `SELECT p.creator_id AS creatorId, a.uid AS id, a.name, a.ext, a.modification_time AS modificationTime
       FROM creator_profile_images p
       JOIN assets a ON a.rowid_pk=p.asset_id
       WHERE p.slot='avatar' AND a.is_deleted=0 AND a.media_type IN ('image','animation')`,
    )
    .all() as { creatorId: string; id: string; name: string; ext: string; modificationTime: number }[];
  for (const row of assetPins) {
    if (!result.has(row.creatorId)) {
      result.set(row.creatorId, { kind: "asset", id: row.id, name: row.name, ext: row.ext, modificationTime: row.modificationTime });
    }
  }

  const readyRows = db
    .prepare(
      `SELECT creator_id AS creatorId, site, account, image_hash AS hash, fetched_at AS fetchedAt
       FROM creator_avatars
       WHERE status='ready' AND image_hash IS NOT NULL`,
    )
    .all() as { creatorId: string; site: AvatarSite; account: string; hash: string; fetchedAt: number }[];

  const best = new Map<string, { rank: number; site: AvatarSite; account: string; hash: string; fetchedAt: number }>();
  for (const row of readyRows) {
    if (result.has(row.creatorId) || !orderSet.has(row.site)) continue;
    const rank = siteRank(policy.order, row.site);
    const prev = best.get(row.creatorId);
    if (
      !prev ||
      rank < prev.rank ||
      (rank === prev.rank &&
        (row.fetchedAt > prev.fetchedAt ||
          (row.fetchedAt === prev.fetchedAt && row.account.localeCompare(prev.account) < 0)))
    ) {
      best.set(row.creatorId, { rank, site: row.site, account: row.account, hash: row.hash, fetchedAt: row.fetchedAt });
    }
  }
  for (const [creatorId, row] of best) {
    result.set(creatorId, { kind: "social", hash: row.hash, site: row.site, account: row.account, fetchedAt: row.fetchedAt });
  }
  return result;
}

export function readCreatorAvatarBlobFromDb(
  db: Db,
  hash: string,
): { mime: string; width: number; height: number; dataBase64: string } | null {
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const row = db
    .prepare("SELECT mime, width, height, bytes FROM creator_avatar_blobs WHERE hash=?")
    .get(hash) as { mime: string; width: number; height: number; bytes: Buffer } | undefined;
  if (!row) return null;
  return { mime: row.mime, width: row.width, height: row.height, dataBase64: row.bytes.toString("base64") };
}

export function readCreatorAvatarBlobBytesFromDb(
  db: Db,
  hash: string,
): { mime: string; width: number; height: number; bytes: Buffer } | null {
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const row = db
    .prepare("SELECT mime, width, height, bytes FROM creator_avatar_blobs WHERE hash=?")
    .get(hash) as { mime: string; width: number; height: number; bytes: Buffer } | undefined;
  if (!row) return null;
  return { mime: row.mime, width: row.width, height: row.height, bytes: row.bytes };
}

function parseUrlStrings(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function collectCreatorAvatarAccountsFromDb(
  db: Db,
  creatorId: string,
  parseAccount: (raw: string, hintProvider?: string) => AvatarAccount | null,
  order?: readonly AvatarSite[],
): AvatarAccount[] {
  const accounts = new Map<string, AvatarAccount>();
  const add = (raw: unknown, hint?: string) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const parsed = parseAccount(raw, hint);
    if (!parsed) return;
    const key = `${parsed.site}:${parsed.account}`;
    if (!accounts.has(key)) accounts.set(key, parsed);
  };

  for (const row of db.prepare("SELECT provider, external_id FROM creator_identities WHERE creator_id=? AND provider='pixiv'").all(creatorId) as { provider: string; external_id: string }[]) {
    add(row.external_id, row.provider);
  }
  for (const row of db.prepare("SELECT provider, tag FROM creator_sources WHERE creator_id=? AND provider IN ('pixiv','x','misskey','mastodon','bluesky','gallery')").all(creatorId) as { provider: string; tag: string }[]) {
    add(row.tag, row.provider);
  }
  for (const row of db.prepare("SELECT provider, tag FROM creator_extra_sources WHERE creator_id=? AND provider IN ('pixiv','x','misskey','mastodon','bluesky','gallery') AND tag<>'' ORDER BY rowid").all(creatorId) as { provider: string; tag: string }[]) {
    add(row.tag, row.provider);
  }
  for (const url of parseUrlStrings(db.prepare("SELECT urls FROM creator_remote WHERE creator_id=?").pluck().get(creatorId))) add(url);
  for (const url of parseUrlStrings(db.prepare("SELECT urls FROM creator_avatar_links WHERE creator_id=?").pluck().get(creatorId))) add(url);

  const activeOrder = order ?? avatarPolicyFromDb(db).order;
  return [...accounts.values()].sort((a, b) => {
    const rankDiff = siteRank(activeOrder, a.site) - siteRank(activeOrder, b.site);
    if (rankDiff !== 0) return rankDiff;
    return a.account.localeCompare(b.account);
  });
}

export const CREATOR_DDL = `
CREATE TABLE IF NOT EXISTS creators (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]',
  favorite INTEGER NOT NULL DEFAULT 0, subscribed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS creator_names ON creators(name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS creator_notes (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  note TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_identities (
  provider TEXT NOT NULL, external_id TEXT NOT NULL,
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  PRIMARY KEY(provider,external_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_folders (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  PRIMARY KEY(creator_id,folder_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS creator_folder_lookup ON creator_folders(folder_id);
CREATE TABLE IF NOT EXISTS asset_creators (
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  PRIMARY KEY(asset_id,creator_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS creator_assets ON asset_creators(creator_id,asset_id);
CREATE TABLE IF NOT EXISTS creator_usage (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  n INTEGER NOT NULL DEFAULT 0 CHECK(n >= 0),
  updated INTEGER NOT NULL DEFAULT 0,
  recent INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS creator_usage_new AFTER INSERT ON creators BEGIN
  INSERT OR IGNORE INTO creator_usage(creator_id, n, updated, recent) VALUES (NEW.id, 0, 0, 0);
END;
CREATE TRIGGER IF NOT EXISTS creator_usage_link AFTER INSERT ON asset_creators
WHEN (SELECT is_deleted FROM assets WHERE rowid_pk = NEW.asset_id) = 0 BEGIN
  INSERT INTO creator_usage(creator_id, n, updated, recent)
  SELECT NEW.creator_id, 1, a.modification_time, a.created_at FROM assets a WHERE a.rowid_pk = NEW.asset_id
  ON CONFLICT(creator_id) DO UPDATE SET
    n = creator_usage.n + 1,
    updated = MAX(creator_usage.updated, excluded.updated),
    recent = MAX(creator_usage.recent, excluded.recent);
END;
CREATE TRIGGER IF NOT EXISTS creator_usage_unlink AFTER DELETE ON asset_creators
WHEN (SELECT is_deleted FROM assets WHERE rowid_pk = OLD.asset_id) = 0 BEGIN
  UPDATE creator_usage
  SET n = MAX(0, n - 1),
      updated = CASE WHEN n <= 1 THEN 0 ELSE updated END,
      recent = CASE WHEN n <= 1 THEN 0 ELSE recent END
  WHERE creator_id = OLD.creator_id;
END;
CREATE TRIGGER IF NOT EXISTS creator_usage_trash AFTER UPDATE OF is_deleted ON assets
WHEN OLD.is_deleted <> NEW.is_deleted BEGIN
  UPDATE creator_usage
  SET n = MAX(0, n + OLD.is_deleted - NEW.is_deleted),
      updated = CASE
        WHEN n + OLD.is_deleted - NEW.is_deleted <= 0 THEN 0
        WHEN NEW.is_deleted = 0 THEN MAX(updated, NEW.modification_time)
        ELSE updated
      END,
      recent = CASE
        WHEN n + OLD.is_deleted - NEW.is_deleted <= 0 THEN 0
        WHEN NEW.is_deleted = 0 THEN MAX(recent, NEW.created_at)
        ELSE recent
      END
  WHERE creator_id IN (SELECT creator_id FROM asset_creators WHERE asset_id = OLD.rowid_pk);
END;
CREATE TRIGGER IF NOT EXISTS creator_usage_mod AFTER UPDATE OF modification_time ON assets
WHEN NEW.is_deleted = 0 AND NEW.modification_time > OLD.modification_time BEGIN
  UPDATE creator_usage
  SET updated = MAX(updated, NEW.modification_time)
  WHERE creator_id IN (SELECT creator_id FROM asset_creators WHERE asset_id = NEW.rowid_pk);
END;
-- Cascading deletes run after the parent disappears, so creator_usage_unlink skips them.
CREATE TRIGGER IF NOT EXISTS creator_usage_purge BEFORE DELETE ON assets
WHEN OLD.is_deleted = 0 BEGIN
  UPDATE creator_usage
  SET n = MAX(0, n - 1),
      updated = CASE WHEN n <= 1 THEN 0 ELSE updated END,
      recent = CASE WHEN n <= 1 THEN 0 ELSE recent END
  WHERE creator_id IN (SELECT creator_id FROM asset_creators WHERE asset_id = OLD.rowid_pk);
END;
CREATE TABLE IF NOT EXISTS creator_profile_images (
  creator_id TEXT NOT NULL, slot TEXT NOT NULL CHECK(slot IN ('banner','avatar')),
  asset_id INTEGER NOT NULL, position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 100),
  PRIMARY KEY(creator_id,slot),
  FOREIGN KEY(asset_id,creator_id) REFERENCES asset_creators(asset_id,creator_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS creator_group_colors (
  group_id TEXT PRIMARY KEY REFERENCES creator_groups(id) ON DELETE CASCADE,
  tone INTEGER NOT NULL CHECK(tone BETWEEN 0 AND 7)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_group_members (
  group_id TEXT NOT NULL REFERENCES creator_groups(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  PRIMARY KEY(group_id,creator_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_creator_group_members_creator ON creator_group_members(creator_id,group_id);
CREATE INDEX IF NOT EXISTS idx_creator_identities_creator ON creator_identities(creator_id,provider,external_id);
CREATE TABLE IF NOT EXISTS works (id TEXT PRIMARY KEY, title TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS work_pages (
  asset_id INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  page INTEGER NOT NULL CHECK(page>=0), UNIQUE(work_id,page)
);
CREATE TRIGGER IF NOT EXISTS delete_empty_work AFTER DELETE ON work_pages
WHEN NOT EXISTS(SELECT 1 FROM work_pages WHERE work_id=OLD.work_id)
BEGIN DELETE FROM works WHERE id=OLD.work_id; END;
CREATE TABLE IF NOT EXISTS creator_sync_items (
  source_key TEXT PRIMARY KEY, md5 TEXT, asset_id INTEGER REFERENCES assets(rowid_pk) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS creator_sync_md5 ON creator_sync_items(md5);
CREATE INDEX IF NOT EXISTS creator_sync_asset ON creator_sync_items(asset_id);
CREATE TABLE IF NOT EXISTS creator_image_signatures (
  asset_id INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  blob_id INTEGER NOT NULL, md5 TEXT NOT NULL, light INTEGER, pixels BLOB,
  width INTEGER NOT NULL, height INTEGER NOT NULL, lossless INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS creator_image_md5 ON creator_image_signatures(md5);
CREATE TABLE IF NOT EXISTS creator_sources (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('gelbooru','danbooru','pixiv','x','misskey','mastodon','bluesky','bilibili','gallery')),
  tag TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS creator_extra_sources (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, tag TEXT NOT NULL, last_sync TEXT, PRIMARY KEY(creator_id,provider,tag)
);
CREATE TABLE IF NOT EXISTS creator_maintenance (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  destination TEXT, separate INTEGER NOT NULL DEFAULT 0, findings TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS creator_operations (
  id INTEGER PRIMARY KEY, creator_id TEXT NOT NULL, label TEXT NOT NULL,
  prior TEXT NOT NULL, result TEXT NOT NULL, updated INTEGER NOT NULL, undone INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS creator_watches (
  folder_id INTEGER PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS creator_topics (
  id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS creator_preferences (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE, rules TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_sync_window (
  id INTEGER PRIMARY KEY CHECK(id=1), start INTEGER NOT NULL, end INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_schedule (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  hours INTEGER NOT NULL CHECK(hours BETWEEN 1 AND 720),
  due INTEGER NOT NULL, last_error TEXT
);
CREATE TABLE IF NOT EXISTS creator_default_schedule (
  creator_id TEXT PRIMARY KEY REFERENCES creator_schedule(creator_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS creator_schedule_due ON creator_schedule(due);
CREATE TABLE IF NOT EXISTS creator_subscription (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  policy TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_remote (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  urls TEXT NOT NULL, ignored TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS creator_remote_checks (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  checked_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_extra_cursors (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  tag TEXT NOT NULL,
  last_post_id TEXT,
  PRIMARY KEY(creator_id, provider, tag)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_source_health (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, tag TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
  state TEXT, reason TEXT, checked INTEGER, elapsed INTEGER, success INTEGER, site TEXT,
  PRIMARY KEY(creator_id, provider, tag)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_site_checks (
  site TEXT PRIMARY KEY, started INTEGER NOT NULL, updated INTEGER NOT NULL,
  attempts INTEGER NOT NULL, successes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_sync_exclusions (source_key TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_review_skip (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL, PRIMARY KEY(creator_id,source_key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_sync_jobs (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  plan TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_sync_payload (
  creator_id TEXT PRIMARY KEY REFERENCES creator_sync_jobs(creator_id) ON DELETE CASCADE,
  posts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creator_sync_results (
  creator_id TEXT REFERENCES creator_sync_jobs(creator_id) ON DELETE CASCADE,
  position INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY(creator_id,position)
);
CREATE TABLE IF NOT EXISTS creator_scan (
  creator_id TEXT REFERENCES creators(id) ON DELETE CASCADE,
  source TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(creator_id,source)
);
CREATE TABLE IF NOT EXISTS creator_scan_pages (
  creator_id TEXT NOT NULL, source TEXT NOT NULL, page INTEGER NOT NULL, posts TEXT NOT NULL,
  PRIMARY KEY(creator_id,source,page),
  FOREIGN KEY(creator_id,source) REFERENCES creator_scan(creator_id,source) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS creator_feed (
  asset_id INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  received INTEGER NOT NULL, unread INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS creator_feed_unread ON creator_feed(unread,asset_id);
CREATE INDEX IF NOT EXISTS creator_feed_received ON creator_feed(received DESC, asset_id DESC);
CREATE INDEX IF NOT EXISTS creator_feed_unread_received ON creator_feed(unread, received DESC, asset_id DESC);
CREATE TABLE IF NOT EXISTS creator_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL, title TEXT NOT NULL,
  options TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', detail TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS creator_task_updates ON creator_tasks(updated);
CREATE INDEX IF NOT EXISTS creator_task_state ON creator_tasks(state,id);
CREATE INDEX IF NOT EXISTS creator_task_sync_queue ON creator_tasks(kind,state,id);
CREATE UNIQUE INDEX IF NOT EXISTS creator_task_pending ON creator_tasks(kind,target)
  WHERE state IN ('queued','running','paused','failed');
CREATE TABLE IF NOT EXISTS creator_suggestions (
  provider TEXT NOT NULL, external_id TEXT NOT NULL,
  PRIMARY KEY(provider,external_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_follow_scans (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, tag TEXT NOT NULL, next_scan INTEGER NOT NULL, ids TEXT NOT NULL,
  PRIMARY KEY(creator_id,provider,tag)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_candidates (
  provider TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT NOT NULL, alias TEXT NOT NULL,
  dismissed INTEGER DEFAULT 0, PRIMARY KEY(provider,external_id)
);
CREATE TABLE IF NOT EXISTS creator_avatar_blobs (
  hash TEXT PRIMARY KEY CHECK(length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  mime TEXT NOT NULL,
  width INTEGER NOT NULL CHECK(width > 0),
  height INTEGER NOT NULL CHECK(height > 0),
  bytes BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_avatars (
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  site TEXT NOT NULL CHECK(site IN ('pixiv','x','fanbox','bluesky','misskey','mastodon','tumblr')),
  account TEXT NOT NULL,
  profile_url TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  image_hash TEXT REFERENCES creator_avatar_blobs(hash) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('ready','missing','error')),
  error TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY(creator_id, site, account)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS creator_avatars_creator ON creator_avatars(creator_id, status, fetched_at DESC);
CREATE TABLE IF NOT EXISTS creator_avatar_selection (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  site TEXT NOT NULL,
  account TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(creator_id, site, account) REFERENCES creator_avatars(creator_id, site, account) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS creator_avatar_links (
  creator_id TEXT PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
  urls TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS delete_unused_avatar_blob AFTER DELETE ON creator_avatars
WHEN OLD.image_hash IS NOT NULL AND NOT EXISTS(SELECT 1 FROM creator_avatars WHERE image_hash=OLD.image_hash)
BEGIN DELETE FROM creator_avatar_blobs WHERE hash=OLD.image_hash; END;
CREATE TRIGGER IF NOT EXISTS update_unused_avatar_blob AFTER UPDATE OF image_hash ON creator_avatars
WHEN OLD.image_hash IS NOT NULL AND OLD.image_hash IS NOT NEW.image_hash
  AND NOT EXISTS(SELECT 1 FROM creator_avatars WHERE image_hash=OLD.image_hash)
BEGIN DELETE FROM creator_avatar_blobs WHERE hash=OLD.image_hash; END;
`;

export class CreatorInputError extends Error {
  readonly statusCode = 400;
}

export class NoDownloadSite extends CreatorInputError {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function creatorDetail(
  db: Db,
  id: string,
  parseAccount?: (raw: string, hintProvider?: string) => AvatarAccount | null,
) {
  const stats = db.prepare(`SELECT coalesce(sum(a.size),0) AS bytes, coalesce(sum(f.unread),0) AS unread,
    count(*) FILTER (WHERE a.star>0) AS starred
    FROM asset_creators ac CROSS JOIN assets a ON a.rowid_pk=ac.asset_id
    LEFT JOIN creator_feed f ON f.asset_id=ac.asset_id
    WHERE ac.creator_id=? AND a.is_deleted=0`).get(id) as { bytes: number; unread: number; starred: number };
  type Image = { id: string; name: string; ext: string; modificationTime: number };
  const images = `SELECT a.uid AS id, a.name, a.ext, a.modification_time AS modificationTime
    FROM asset_creators ac CROSS JOIN assets a ON a.rowid_pk=ac.asset_id
    WHERE ac.creator_id=? AND a.is_deleted=0 AND a.media_type IN ('image','animation')`;
  const chosen = db.prepare(`SELECT p.slot, p.position, a.uid AS id, a.name, a.ext, a.modification_time AS modificationTime
    FROM creator_profile_images p JOIN assets a ON a.rowid_pk=p.asset_id
    WHERE p.creator_id=? AND a.is_deleted=0 AND a.media_type IN ('image','animation')`)
    .all(id) as (Image & {slot: "avatar" | "banner"; position: number})[];
  const cover = chosen.find(p => p.slot === "banner");
  const banner = cover ?? db.prepare(images + ` ORDER BY (a.width > a.height AND a.height > 0) DESC,
    a.width * a.height DESC, a.width DESC, ac.asset_id DESC LIMIT 1`)
    .get(id) as Image | undefined;
  const resolvedAvatar = resolveCreatorAvatarFromDb(db, id, { includeAssetFallback: true });
  const policy = avatarPolicyFromDb(db);
  const avatarItems = (
    db.prepare(
      `SELECT site, account, profile_url AS profileUrl, source_url AS sourceUrl,
              image_hash AS hash, status, error, fetched_at AS fetchedAt
       FROM creator_avatars
       WHERE creator_id=?`,
    ).all(id) as AvatarItem[]
  ).sort((a, b) => {
    const rankDiff = siteRank(policy.order, a.site) - siteRank(policy.order, b.site);
    if (rankDiff !== 0) return rankDiff;
    return a.account.localeCompare(b.account);
  });
  const avatarState = {
    avatarPolicy: policy,
    avatarSelection: resolvedAvatar.selection,
    avatarAccounts: parseAccount ? collectCreatorAvatarAccountsFromDb(db, id, parseAccount, policy.order) : [],
    avatarItems,
  };
  const avatar = resolvedAvatar.avatar;
  const lastSync = db.prepare(`SELECT max(stamp) FROM (
    SELECT json_extract(progress,'$.lastSuccessfulSyncAt') AS stamp FROM creator_sources WHERE creator_id=?
    UNION ALL SELECT last_sync FROM creator_extra_sources WHERE creator_id=?
  )`).pluck().get(id,id) as string | null;
  const note = db.prepare("SELECT note FROM creator_notes WHERE creator_id=?").pluck().get(id) as string | undefined;
  const identities = db.prepare("SELECT provider,external_id AS tag FROM creator_identities WHERE creator_id=?")
    .all(id) as { provider: string; tag: string }[];
  const override = db.prepare("SELECT policy FROM creator_subscription WHERE creator_id=?").pluck().get(id);
  const subscription: Subscription | null = typeof override === "string" ? JSON.parse(override) : null;
  const inherited = db.prepare("SELECT json_extract(value,'$.subscription') FROM meta WHERE key='creator_sync_policy'").pluck().get();
  const globalSubscription: Subscription | null = typeof inherited === "string" ? JSON.parse(inherited) : null;
  const remoteUrls = parseUrlStrings(db.prepare("SELECT urls FROM creator_remote WHERE creator_id=?").pluck().get(id));
  return { ...stats, subscription, globalSubscription, banner: banner ?? null, avatar, lastSync, identities, remoteUrls, note: note ?? "",
    bannerPosition: cover?.position ?? 35, customBanner: Boolean(cover), customAvatar: resolvedAvatar.customAvatar,
    ...avatarState };
}

export type CreatorPreview = { id: string; modificationTime: number };

export function creatorPreviews(db: Db, creatorIds: readonly string[]): Record<string, CreatorPreview[]> {
  const unique = [...new Set(creatorIds.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, 100);
  if (!unique.length) return {};
  const rows = db
    .prepare(
      `SELECT c.id,
         (SELECT json_group_array(json_object('id', uid, 'modificationTime', modification_time)) FROM (
           SELECT art.uid, art.modification_time
           FROM asset_creators ac CROSS JOIN assets art ON art.rowid_pk = ac.asset_id
           WHERE ac.creator_id = c.id AND art.is_deleted = 0 AND art.media_type IN ('image', 'animation')
           ORDER BY ac.asset_id DESC LIMIT 3
         )) previews
       FROM creators c
       WHERE c.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(unique)) as Array<{ id: string; previews: string }>;
  const result: Record<string, CreatorPreview[]> = {};
  for (const row of rows) {
    result[row.id] = JSON.parse(row.previews) as CreatorPreview[];
  }
  return result;
}

export type CreatorSortStats = { id: string; recent: number; unread: number; starred: number };

const UNREAD_COUNT_SQL = `SELECT count(*) FROM creator_feed
  WHERE unread = 1 AND asset_id NOT IN (SELECT rowid_pk FROM assets WHERE is_deleted = 1)`;

function hasCreatorUsageRecentColumn(db: Db): boolean {
  const cols = db.prepare("SELECT name FROM pragma_table_info('creator_usage')").pluck().all() as string[];
  return cols.includes("recent");
}

function queryIndexedStarredByCreator(db: Db): Array<{ id: string; starred: number }> {
  return db
    .prepare(
      `SELECT ac.creator_id AS id, COUNT(*) AS starred
       FROM assets a INDEXED BY idx_assets_star
       CROSS JOIN asset_creators ac ON ac.asset_id = a.rowid_pk
       WHERE a.is_deleted = 0 AND a.star > 0
       GROUP BY ac.creator_id`,
    )
    .all() as Array<{ id: string; starred: number }>;
}

function queryIndexedUnreadByCreator(db: Db): Array<{ id: string; unread: number }> {
  return db
    .prepare(
      `SELECT ac.creator_id AS id, COUNT(*) AS unread
       FROM creator_feed f INDEXED BY creator_feed_unread
       CROSS JOIN assets a ON a.rowid_pk = f.asset_id
       CROSS JOIN asset_creators ac ON ac.asset_id = f.asset_id
       WHERE f.unread = 1 AND a.is_deleted = 0
       GROUP BY ac.creator_id`,
    )
    .all() as Array<{ id: string; unread: number }>;
}

export function creatorSortStats(db: Db): CreatorSortStats[] {
  const usageReady = db.prepare("SELECT value FROM meta WHERE key='creator_usage_ready'").pluck().get() === "1";
  const merged = new Map<string, CreatorSortStats>();
  const ensure = (id: string): CreatorSortStats => {
    let entry = merged.get(id);
    if (!entry) {
      entry = { id, recent: 0, unread: 0, starred: 0 };
      merged.set(id, entry);
    }
    return entry;
  };

  if (usageReady) {
    const recentExpr = hasCreatorUsageRecentColumn(db)
      ? "CASE WHEN recent > 0 THEN recent ELSE updated END"
      : "updated";
    const usageRows = db
      .prepare(`SELECT creator_id AS id, ${recentExpr} AS recent FROM creator_usage WHERE n > 0`)
      .all() as Array<{ id: string; recent: number }>;
    for (const row of usageRows) {
      ensure(row.id).recent = Number(row.recent ?? 0);
    }
    for (const row of queryIndexedUnreadByCreator(db)) {
      ensure(row.id).unread = Number(row.unread ?? 0);
    }
    for (const row of queryIndexedStarredByCreator(db)) {
      ensure(row.id).starred = Number(row.starred ?? 0);
    }
    return [...merged.values()];
  }

  return db
    .prepare(
      `SELECT ac.creator_id AS id, max(a.created_at) AS recent,
         count(*) FILTER (WHERE f.unread = 1) AS unread,
         count(*) FILTER (WHERE a.star > 0) AS starred
       FROM asset_creators ac JOIN assets a ON a.rowid_pk = ac.asset_id
       LEFT JOIN creator_feed f ON f.asset_id = ac.asset_id
       WHERE a.is_deleted = 0 GROUP BY ac.creator_id`,
    )
    .all() as CreatorSortStats[];
}

export function computeCreatorUsage(db: Db): Array<{ id: string; count: number; updated: number; recent: number }> {
  return db
    .prepare(
      `SELECT c.id, coalesce(s.n, 0) AS count, coalesce(s.updated, 0) AS updated, coalesce(s.recent, 0) AS recent
       FROM creators c
       LEFT JOIN (
         SELECT ac.creator_id, count(*) AS n, max(a.modification_time) AS updated, max(a.created_at) AS recent
         FROM asset_creators ac JOIN assets a ON a.rowid_pk = ac.asset_id
         WHERE a.is_deleted = 0
         GROUP BY ac.creator_id
       ) s ON s.creator_id = c.id`,
    )
    .all() as Array<{ id: string; count: number; updated: number; recent: number }>;
}

export function listCreators(db: Db) {
  const usageReady = db.prepare("SELECT value FROM meta WHERE key='creator_usage_ready'").pluck().get() === "1";
  const rows = db.prepare(`${
    usageReady
      ? ""
      : `WITH counts AS (
           SELECT ac.creator_id, count(*) n, max(a.modification_time) updated
           FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
           WHERE a.is_deleted=0 GROUP BY ac.creator_id
         ) `
  }SELECT c.*,
      t.id IS NOT NULL topic,coalesce(p.rules,'{}') rules,
      CASE WHEN d.creator_id IS NOT NULL THEN -1 ELSE s.hours END hours,
      s.last_error sync_error,s.due,json_extract(sub.policy,'$.mode') strategy,
      json_extract(j.plan,'$.review') review,src.provider,src.tag source_tag,
      coalesce(n.updated,0) updated,
      (SELECT json_group_array(json_object('id',uid,'modificationTime',modification_time)) FROM (
        SELECT art.uid,art.modification_time FROM asset_creators ac INDEXED BY creator_assets
        CROSS JOIN assets art ON art.rowid_pk=ac.asset_id
        WHERE ac.creator_id=c.id AND art.is_deleted=0 AND art.media_type IN ('image','animation')
        ORDER BY ac.asset_id DESC LIMIT 3
      )) previews,
      coalesce(n.n,0) count
    FROM creators c
    LEFT JOIN creator_topics t ON t.id=c.id
    LEFT JOIN creator_preferences p ON p.creator_id=c.id
    LEFT JOIN creator_default_schedule d ON d.creator_id=c.id
    LEFT JOIN creator_schedule s ON s.creator_id=c.id
    LEFT JOIN creator_subscription sub ON sub.creator_id=c.id
    LEFT JOIN creator_sync_jobs j ON j.creator_id=c.id
    LEFT JOIN creator_sources src ON src.creator_id=c.id
    LEFT JOIN ${usageReady ? "creator_usage" : "counts"} n ON n.creator_id=c.id
    ORDER BY c.name COLLATE NOCASE,c.id`).all() as {
      updated:number; previews:string; due:number|null; strategy:"priority"|"all"|null; review:number|null;
      id:string; name:string; topic:number; rules:string; hours:number|null; sync_error:string|null; provider:Provider|null; source_tag:string|null; aliases:string; favorite:number; subscribed:number; count:number;
    }[];
  const accountsMap = new Map<string, { provider: Provider; tag: string }[]>();
  const extrasMap = new Map<string, Record<string, string>>();
  for (const r of db.prepare("SELECT creator_id, provider, tag FROM creator_extra_sources ORDER BY rowid").all() as { creator_id: string; provider: Provider; tag: string }[]) {
    let list = accountsMap.get(r.creator_id);
    if (!list) {
      list = [];
      accountsMap.set(r.creator_id, list);
    }
    list.push({ provider: r.provider, tag: r.tag });
    let map = extrasMap.get(r.creator_id);
    if (!map) {
      map = {};
      extrasMap.set(r.creator_id, map);
    }
    if (!Object.hasOwn(map, r.provider)) map[r.provider] = r.tag;
  }
  const foldersMap = new Map<string, string[]>();
  for (const r of db.prepare("SELECT cf.creator_id, f.uid FROM creator_folders cf JOIN folders f ON cf.folder_id = f.id").all() as { creator_id: string; uid: string }[]) {
    let list = foldersMap.get(r.creator_id);
    if (!list) {
      list = [];
      foldersMap.set(r.creator_id, list);
    }
    list.push(r.uid);
  }
  const groupsMap = new Map<string, string[]>();
  for (const r of db.prepare("SELECT creator_id, group_id FROM creator_group_members").all() as { creator_id: string; group_id: string }[]) {
    let list = groupsMap.get(r.creator_id);
    if (!list) {
      list = [];
      groupsMap.set(r.creator_id, list);
    }
    list.push(r.group_id);
  }
  const avatars = resolveAllCreatorAvatarsFromDb(db);
  return {
    countsReady: usageReady,
    partial: false,
    enabled: db.prepare("SELECT coalesce(json_extract(value,'$.enabled'),1) FROM meta WHERE key='creator_sync_policy'").pluck().get() !== 0,
    unread: db.prepare(UNREAD_COUNT_SQL).pluck().get() as number,
    creators: rows.map(row => ({
      due:row.due, strategy:row.strategy, review:Boolean(row.review),
      id: row.id, name: row.name, topic:Boolean(row.topic),
      accounts: accountsMap.get(row.id) ?? [],
      extras: extrasMap.get(row.id) ?? {},
      rules: (row.rules === "{}" ? {} : JSON.parse(row.rules)) as {ratings?:string[];includeTags?:string[];excludeTags?:string[];maxItems?:number;initialAfter?:string;convert?:string;includeVideos?:boolean},
      hours:row.hours, syncError:row.sync_error, provider:row.provider, sourceTag:row.source_tag,
      count: row.count, favorite: Boolean(row.favorite), subscribed: Boolean(row.subscribed),
      aliases: (row.aliases === "[]" ? [] : JSON.parse(row.aliases)) as string[],
      folderIds: foldersMap.get(row.id) ?? [],
      updated: row.updated,
      previews: JSON.parse(row.previews) as { id: string; modificationTime: number }[],
      groups: groupsMap.get(row.id) ?? [],
      avatar: avatars.get(row.id) ?? null,
    })),
    groups: db.prepare(`SELECT g.id,g.name,t.tone FROM creator_groups g
      LEFT JOIN creator_group_colors t ON g.id=t.group_id ORDER BY g.name`).all() as { id:string; name:string; tone:number|null }[],
  };
}

export function listCreatorsSummary(db: Db): ReturnType<typeof listCreators> {
  const usageReady = db.prepare("SELECT value FROM meta WHERE key='creator_usage_ready'").pluck().get() === "1";
  const rows = db.prepare(`${
    usageReady
      ? ""
      : `WITH counts AS (
           SELECT ac.creator_id, count(*) n, max(a.modification_time) updated
           FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
           WHERE a.is_deleted=0 GROUP BY ac.creator_id
         ) `
  }SELECT c.id, c.name, c.aliases, c.favorite, c.subscribed,
      t.id IS NOT NULL AS topic,
      coalesce(u.n, 0) AS count,
      coalesce(u.updated, 0) AS updated
    FROM creators c
    LEFT JOIN creator_topics t ON t.id = c.id
    LEFT JOIN ${usageReady ? "creator_usage" : "counts"} u ON u.creator_id = c.id
    ORDER BY c.name COLLATE NOCASE, c.id`).all() as {
      id: string; name: string; aliases: string; favorite: number; subscribed: number;
      topic: number; count: number; updated: number;
    }[];
  const groupsMap = new Map<string, string[]>();
  for (const r of db.prepare("SELECT creator_id, group_id FROM creator_group_members").all() as { creator_id: string; group_id: string }[]) {
    let list = groupsMap.get(r.creator_id);
    if (!list) {
      list = [];
      groupsMap.set(r.creator_id, list);
    }
    list.push(r.group_id);
  }
  const avatars = resolveAllCreatorAvatarsFromDb(db);
  return {
    countsReady: usageReady,
    partial: true,
    enabled: true,
    unread: db.prepare(UNREAD_COUNT_SQL).pluck().get() as number,
    creators: rows.map(row => ({
      due: null as number | null,
      strategy: null as "priority" | "all" | null,
      review: false,
      id: row.id,
      name: row.name,
      topic: Boolean(row.topic),
      accounts: [] as { provider: Provider; tag: string }[],
      extras: {} as Record<string, string>,
      rules: {} as { ratings?: string[]; includeTags?: string[]; excludeTags?: string[]; maxItems?: number; initialAfter?: string; convert?: string; includeVideos?: boolean },
      hours: null as number | null,
      syncError: null as string | null,
      provider: null as Provider | null,
      sourceTag: null as string | null,
      count: row.count,
      favorite: Boolean(row.favorite),
      subscribed: Boolean(row.subscribed),
      aliases: (row.aliases === "[]" ? [] : JSON.parse(row.aliases)) as string[],
      folderIds: [] as string[],
      updated: row.updated,
      previews: [] as { id: string; modificationTime: number }[],
      groups: groupsMap.get(row.id) ?? [],
      avatar: avatars.get(row.id) ?? null,
    })),
    groups: db.prepare(`SELECT g.id,g.name,t.tone FROM creator_groups g
      LEFT JOIN creator_group_colors t ON g.id=t.group_id ORDER BY g.name`).all() as { id: string; name: string; tone: number | null }[],
  };
}

/** This server runs gallery-dl with local account settings. Only the device owner can add custom hosts. */
export function validateGalleryUrl(value:string) {
  if (isUnsupportedSyncUrl(value)) throw new CreatorInputError(UNSUPPORTED_SYNC_MESSAGE);
  const hosts=(process.env.RAVEN_GALLERY_HOSTS ?? "").split(",").map(h=>h.trim().toLowerCase());
  let url:URL;
  try { url=new URL(value); } catch { throw new CreatorInputError("需要完整的 HTTPS 来源地址"); }
  if(url.protocol!=="https:" || url.username || url.password || url.port || url.hash ||
    [...url.searchParams.keys()].some(key=>/token|auth|secret|pass|key|signature|cookie/i.test(key)))
    throw new CreatorInputError("请使用无认证参数的公开 HTTPS 地址");
  if(!gallerySiteForUrl(url) && !hosts.includes(url.hostname))throw new CreatorInputError("请先在服务器 RAVEN_GALLERY_HOSTS 中允许该域名");
  return url.href;
}

function nameOf(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200) throw new CreatorInputError("名称应为 1 到 200 个字符");
  return value.trim();
}

export function setSchedule(db: Db, id: string, interval: unknown) {
  if (interval === 0) {
    db.prepare("DELETE FROM creator_schedule WHERE creator_id=?").run(id);
    return;
  }
  const follow = interval === -1;
  const hours = follow ? db.prepare("SELECT coalesce((SELECT json_extract(value,'$.hours') FROM meta WHERE key='creator_sync_policy'),24)").pluck().get() : interval;
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 720)
    throw new CreatorInputError("请选择 1 到 720 小时的间隔");
  const ready = db.prepare(`SELECT 1 FROM creators WHERE id=? AND subscribed=1 AND
    EXISTS(SELECT 1 FROM creator_sources WHERE creator_id=creators.id)`).get(id);
  if (!ready) throw new CreatorInputError("请先订阅并设置来源");
  db.prepare(`INSERT INTO creator_schedule(creator_id,hours,due) VALUES (?,?,?)
    ON CONFLICT(creator_id) DO UPDATE SET hours=excluded.hours,due=excluded.due,last_error=NULL`).run(id,hours,Date.now());
  if (follow) db.prepare("INSERT OR IGNORE INTO creator_default_schedule VALUES (?)").run(id);
  else db.prepare("DELETE FROM creator_default_schedule WHERE creator_id=?").run(id);
}

// Called inside the Vault writer transaction. Reject stale IDs instead of partially applying a selection.
export function mutateCreator(db: Db, input: Record<string, unknown>) {
  const { action, id } = input;
  if (action==="syncWindow") {
    const {start,end}=input;
    if(![start,end].every(h=>typeof h==="number" && Number.isInteger(h) && h>=0 && h<24))
      throw new CreatorInputError("请选择有效的小时");
    db.prepare("INSERT OR REPLACE INTO creator_sync_window VALUES(1,?,?)").run(start,end);
    return "window";
  }
  if (action === "scheduleSubscriptions" || action === "subscribeCreators") {
    const { ids } = input;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(id => typeof id==="string"))
      throw new CreatorInputError("请选择 1 到 500 位创作者");
    const subscribe = action === "subscribeCreators";
    const configured = db.prepare(`SELECT id FROM creators c WHERE subscribed=?
      AND c.id IN (SELECT value FROM json_each(?))
      AND (c.subscribed=1 OR NOT EXISTS(SELECT 1 FROM creator_topics WHERE id=c.id))
      AND NOT EXISTS(SELECT 1 FROM creator_schedule WHERE creator_id=c.id)
      AND EXISTS(SELECT 1 FROM creator_sources WHERE creator_id=c.id)`).pluck().all(subscribe ? 0 : 1, JSON.stringify(ids)) as string[];
    const enable = db.prepare("UPDATE creators SET subscribed=1 WHERE id=?");
    for (const id of configured) {
      if (subscribe) enable.run(id);
      setSchedule(db,id,-1);
    }
    return "subscriptions";
  }
  if (action === "readFeed") {
    if (input.assetUids === undefined) db.prepare("UPDATE creator_feed SET unread=0 WHERE unread=1").run();
    else {
      if (!Array.isArray(input.assetUids) || !input.assetUids.length || !input.assetUids.every(x => typeof x==="string"))
        throw new CreatorInputError("请选择要标记的作品");
      db.prepare("UPDATE creator_feed SET unread=? WHERE asset_id IN (SELECT rowid_pk FROM assets WHERE uid IN (SELECT value FROM json_each(?)))")
        .run(Number(input.unread === true),JSON.stringify(input.assetUids));
    }
    return "feed";
  }
  if (action === "editMemberships") {
    if (typeof input.member !== "boolean" || !Array.isArray(input.groups) || !input.groups.length)
      throw new CreatorInputError("缺少分组变更");
    const write = db.prepare(input.member ? "INSERT OR IGNORE INTO creator_group_members VALUES (?,?)"
      : "DELETE FROM creator_group_members WHERE group_id=? AND creator_id=?");
    // Only apply the expected delta. A stale edit must not undo someone else's membership later.
    for (const entry of input.groups) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1]))
        throw new CreatorInputError("无效的分组变更");
      for (const person of entry[1]) {
        if (typeof person !== "string" || !write.run(entry[0], person).changes)
          throw new CreatorInputError("分组成员已变化，请刷新后重试");
      }
    }
    return "memberships";
  }
  function saveTone(groupId: string) {
    if (input.tone === undefined) return;
    if (typeof input.tone !== "number" || !Number.isInteger(input.tone) || input.tone < 0 || input.tone > 7)
      throw new CreatorInputError("无效的分组颜色");
    db.prepare("INSERT OR REPLACE INTO creator_group_colors VALUES (?,?)").run(groupId, input.tone);
  }
  if (action === "create" || action === "createGroup") {
    const key = randomUUID();
    const table = action === "create" ? "creators" : "creator_groups";
    if (!db.prepare(`INSERT OR IGNORE INTO ${table}(id,name) VALUES (?,?)`).run(key, nameOf(input.name)).changes)
      throw new CreatorInputError("分组名称已存在");
    if (action === "createGroup") saveTone(key);
    if(action==="createGroup" && typeof input.memberId==="string")
      db.prepare("INSERT INTO creator_group_members VALUES (?,?)").run(key,input.memberId);
    if(action==="create" && input.topic===true) db.prepare("INSERT INTO creator_topics VALUES (?)").run(key);
    return key;
  }
  if (action === "createWork") {
    const uids = input.assetUids;
    if (!Array.isArray(uids) || uids.length < 2 || uids.length > 500 || !uids.every(uid => typeof uid === "string") ||
      new Set(uids).size !== uids.length) throw new CreatorInputError("请选择 2 到 500 张不同的图片");
    const key = randomUUID();
    const find = db.prepare(`SELECT a.rowid_pk,a.name FROM assets a LEFT JOIN work_pages wp ON wp.asset_id=a.rowid_pk
      WHERE a.uid=? AND a.is_deleted=0 AND a.media_type IN ('image','animation') AND wp.asset_id IS NULL`);
    const page = db.prepare("INSERT INTO work_pages(asset_id,work_id,page) VALUES (?,?,?)");
    uids.forEach((uid,index) => {
      const asset = find.get(uid) as { rowid_pk:number; name:string } | undefined;
      if (!asset) throw new CreatorInputError("仅可组合尚未归入作品的图片");
      if (index === 0) db.prepare("INSERT INTO works VALUES (?,?)").run(key,asset.name);
      page.run(asset.rowid_pk,key,index);
    });
    return key;
  }
  if (action === "splitWork" && typeof id === "string") {
    if (!db.prepare("DELETE FROM works WHERE id=?").run(id).changes) throw new CreatorInputError("作品不存在");
    return id;
  }
  if ((action === "renameGroup" || action === "groupMembers") && typeof id === "string") {
    if (!db.prepare("SELECT 1 FROM creator_groups WHERE id=?").get(id)) throw new CreatorInputError("分组不存在");
    if (action === "renameGroup") {
      saveTone(id);
      if (!db.prepare("UPDATE OR IGNORE creator_groups SET name=? WHERE id=?").run(nameOf(input.name), id).changes)
        throw new CreatorInputError("分组名称已存在");
    } else {
      if (!Array.isArray(input.changes)) throw new CreatorInputError("缺少分组成员");
      for (const entry of input.changes) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "boolean")
          throw new CreatorInputError("无效的分组成员");
        mutateCreator(db, { action: "group", id: entry[0], member: entry[1], groupId: id });
      }
    }
    return id;
  }
  if (action === "deleteGroup" && typeof id === "string") {
    if (!db.prepare("DELETE FROM creator_groups WHERE id=?").run(id).changes) throw new CreatorInputError("分组不存在");
    return id;
  }
  if (typeof id !== "string" || !db.prepare("SELECT 1 FROM creators WHERE id=?").get(id)) throw new CreatorInputError("创作者不存在");
  switch (action) {
    case "deleteCreator":
    case "mergeCreator": {
      const target=input.target;
      const merge=action==="mergeCreator";
      if(merge && (typeof target!=="string"||target===id||!db.prepare("SELECT 1 FROM creators WHERE id=? AND id NOT IN (SELECT id FROM creator_topics)").get(target)))
        throw new CreatorInputError("请选择另一位创作者");
      for(const key of merge?[id,String(target)]:[id]){
        if(db.prepare("SELECT 1 FROM creator_tasks WHERE target=? AND state IN ('queued','running','paused')").get(key)||
          db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(key))throw new CreatorInputError("请先结束相关同步任务");
      }
      if(merge && typeof target==="string"){
        db.prepare("INSERT OR IGNORE INTO asset_creators SELECT asset_id,? FROM asset_creators WHERE creator_id=?").run(target,id);
        db.prepare("INSERT OR IGNORE INTO creator_group_members SELECT group_id,? FROM creator_group_members WHERE creator_id=?").run(target,id);
        db.prepare("INSERT OR IGNORE INTO creator_folders SELECT ?,folder_id FROM creator_folders WHERE creator_id=?").run(target,id);
        db.prepare("UPDATE creator_identities SET creator_id=? WHERE creator_id=?").run(target,id);
        db.prepare("UPDATE OR IGNORE creator_sources SET creator_id=? WHERE creator_id=?").run(target,id);
        db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag) SELECT ?,provider,tag FROM creator_sources WHERE creator_id=?").run(target,id);
        db.prepare("UPDATE OR IGNORE creator_extra_sources SET creator_id=? WHERE creator_id=?").run(target,id);
        const rows=db.prepare("SELECT name,aliases FROM creators WHERE id IN (?,?)").all(id,target) as {name:string;aliases:string}[];
        const aliases=new Set(rows.flatMap(r=>[r.name,...JSON.parse(r.aliases) as string[]]));
        aliases.delete(String(db.prepare("SELECT name FROM creators WHERE id=?").pluck().get(target)));
        db.prepare("UPDATE creators SET aliases=? WHERE id=?").run(JSON.stringify([...aliases]),target);
      }
      db.prepare("DELETE FROM creators WHERE id=?").run(id);
      break;
    }
    case "readCreatorFeed":
      db.prepare(`UPDATE creator_feed SET unread=0 WHERE unread=1 AND asset_id IN (
        SELECT ac.asset_id FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
        WHERE ac.creator_id=? AND a.is_deleted=0
      )`).run(id);
      break;
    case "profileImage": {
      const { slot, assetUid } = input;
      if (slot !== "banner" && slot !== "avatar") throw new CreatorInputError("请选择封面或头像");
      if (assetUid === null) {
        if (slot === "avatar") db.prepare("DELETE FROM creator_avatar_selection WHERE creator_id=?").run(id);
        db.prepare("DELETE FROM creator_profile_images WHERE creator_id=? AND slot=?").run(id,slot);
        break;
      }
      const position = slot === "banner" ? input.position : 50;
      if (typeof position !== "number" || !Number.isInteger(position) || position < 0 || position > 100)
        throw new CreatorInputError("封面位置无效");
      if (typeof assetUid !== "string" || !db.prepare(`INSERT OR REPLACE INTO creator_profile_images
        (creator_id,slot,asset_id,position)
        SELECT ac.creator_id,?,ac.asset_id,? FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
        WHERE ac.creator_id=? AND a.uid=? AND a.is_deleted=0 AND a.media_type IN ('image','animation')`)
        .run(slot,position,id,assetUid).changes)
        throw new CreatorInputError("请选择这位画师的有效图片");
      if (slot === "avatar") db.prepare("DELETE FROM creator_avatar_selection WHERE creator_id=?").run(id);
      break;
    }
    case "preferences": {
      if (db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(id)) throw new CreatorInputError("请先处理当前同步计划");
      const {ratings,includeTags,excludeTags,maxItems,initialAfter,convert,includeVideos}=input;
      for(const list of [ratings,includeTags,excludeTags]) {
        if(!Array.isArray(list) || list.length>200 || !list.every(v=>typeof v==="string" && v.length<=200))
          throw new CreatorInputError("标签或分级无效");
      }
      if((maxItems !== undefined && (typeof maxItems!=="number" || !Number.isInteger(maxItems) || maxItems<0 || maxItems>100000)) ||
        typeof initialAfter!=="string" || initialAfter && !Number.isFinite(Date.parse(initialAfter)) ||
        typeof convert!=="string" || !["","inherit","webp","avif"].includes(convert) ||
        (includeVideos !== undefined && typeof includeVideos !== "boolean")) throw new CreatorInputError("同步参数无效");
      db.prepare("INSERT OR REPLACE INTO creator_preferences VALUES (?,?)")
        .run(id,JSON.stringify({ratings,includeTags,excludeTags,maxItems,initialAfter,convert:convert==="inherit"?undefined:convert,includeVideos}));
      break;
    }
    case "schedule":
      setSchedule(db, id, input.hours);
      break;
    case "setSource": {
      if (typeof input.provider !== "string" || !Object.hasOwn(sites, input.provider)) throw new CreatorInputError("不支持的来源");
      const provider = input.provider as Provider;
      const primary=db.prepare("SELECT provider FROM creator_sources WHERE creator_id=?").pluck().get(id);
      if (db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(id)) throw new CreatorInputError("请先完成或放弃当前计划");
      if (input.remove===true && typeof input.tag==="string") {
        db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=? AND tag=?").run(id,provider,input.tag);
        db.prepare("DELETE FROM creator_source_health WHERE creator_id=? AND provider=? AND tag=?").run(id,provider,input.tag);
        if (input.unbind === true) {
          // Appending another account can mirror the primary row in extra sources.
          const removed = db.prepare("DELETE FROM creator_sources WHERE creator_id=? AND provider=? AND tag=?").run(id,provider,input.tag);
          if (removed.changes) {
            const promoted = db.prepare(`INSERT INTO creator_sources(creator_id,provider,tag)
              SELECT creator_id,provider,tag FROM creator_extra_sources WHERE creator_id=? AND tag<>'' ORDER BY rowid LIMIT 1`).run(id);
            if (!promoted.changes && provider !== "pixiv") {
              db.prepare(`INSERT INTO creator_sources(creator_id,provider,tag)
                SELECT creator_id,provider,external_id FROM creator_identities WHERE creator_id=? AND provider='pixiv'
                AND external_id<>'' AND external_id NOT GLOB '*[^0-9]*'
                AND NOT EXISTS (SELECT 1 FROM creator_extra_sources WHERE creator_id=? AND provider='pixiv')
                ORDER BY external_id LIMIT 1`).run(id,id);
            }
            if (!db.prepare("SELECT 1 FROM creator_sources WHERE creator_id=?").get(id)) {
              db.prepare("DELETE FROM creator_schedule WHERE creator_id=?").run(id);
              db.prepare("UPDATE creators SET subscribed=0 WHERE id=?").run(id);
            }
          }
          if (provider === "pixiv" && db.prepare("SELECT 1 FROM creator_identities WHERE creator_id=? AND provider='pixiv'").get(id)) {
            db.prepare(`INSERT INTO creator_extra_sources(creator_id,provider,tag)
              SELECT ?, 'pixiv', '' WHERE NOT EXISTS (SELECT 1 FROM creator_extra_sources WHERE creator_id=? AND provider='pixiv')
              AND NOT EXISTS (SELECT 1 FROM creator_sources WHERE creator_id=? AND provider='pixiv')`).run(id,id,id);
          }
        }
        break;
      }
      if (!input.append) db.prepare("DELETE FROM creator_source_health WHERE creator_id=? AND provider=?").run(id,provider);
      if(input.remove===true) {
        db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=?").run(id,provider);
        break;
      }
      const rawTag = nameOf(input.tag);
      let tag: string;
      if (provider === "gallery") {
        tag = validateGalleryUrl(rawTag);
      } else {
        try {
          tag = normalizeProviderSource(provider, rawTag);
        } catch (error) {
          throw new CreatorInputError(error instanceof Error ? error.message : "来源标签或链接无效");
        }
      }
      if (/[\r\n\0]/.test(tag)) throw new CreatorInputError("标签无效");
      db.prepare("DELETE FROM creator_source_health WHERE creator_id=? AND provider=? AND tag=?").run(id,provider,tag);
      if (input.append===true && primary===provider) {
        db.prepare(`INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag,last_sync)
          SELECT creator_id,provider,tag,json_extract(progress,'$.sourceSync.'||provider||'.lastSuccessfulSyncAt')
          FROM creator_sources WHERE creator_id=? AND NOT EXISTS
            (SELECT 1 FROM creator_extra_sources WHERE creator_id=? AND provider=?)`).run(id,id,provider);
      }
      if(primary && (primary!==provider || input.append===true)) {
        if (input.append===true) db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=? AND tag=''").run(id,provider);
        else db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=? AND tag<>?").run(id,provider,tag);
        db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag) VALUES (?,?,?)").run(id,provider,tag);
        break;
      }
      db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=?").run(id,provider);
      db.prepare(`INSERT INTO creator_sources(creator_id,provider,tag) VALUES (?,?,?)
        ON CONFLICT(creator_id) DO UPDATE SET provider=excluded.provider,tag=excluded.tag,progress='{}'
        WHERE provider<>excluded.provider OR tag<>excluded.tag`).run(id,provider,tag);
      break;
    }
    case "update":
      if (input.note !== undefined) {
        if (typeof input.note !== "string" || input.note.length > 1000) throw new CreatorInputError("备注不能超过 1000 字");
        db.prepare("INSERT INTO creator_notes VALUES (?,?) ON CONFLICT(creator_id) DO UPDATE SET note=excluded.note")
          .run(id, input.note.trim());
      }
      if (input.subscribed === false) db.prepare("DELETE FROM creator_schedule WHERE creator_id=?").run(id);
      if (input.name !== undefined) db.prepare("UPDATE creators SET name=? WHERE id=?").run(nameOf(input.name),id);
      for (const field of ["favorite","subscribed"]) {
        if (input[field] === undefined) continue;
        if (typeof input[field] !== "boolean") throw new CreatorInputError("无效的状态");
        db.prepare(`UPDATE creators SET ${field}=? WHERE id=?`).run(Number(input[field]),id);
      }
      break;
    case "group": {
      const group = input.groupId;
      if (typeof group !== "string" || !db.prepare("SELECT 1 FROM creator_groups WHERE id=?").get(group) || typeof input.member !== "boolean")
        throw new CreatorInputError("无效的分组");
      db.prepare(input.member ? "INSERT OR IGNORE INTO creator_group_members VALUES (?,?)"
        : "DELETE FROM creator_group_members WHERE group_id=? AND creator_id=?").run(group,id);
      break;
    }
    case "assign":
    case "unassign": {
      const uids = input.assetUids;
      if (!Array.isArray(uids) || !uids.length || uids.length > 500 || !uids.every(uid => typeof uid === "string"))
        throw new CreatorInputError("请选择 1 到 500 个素材");
      const find = db.prepare("SELECT rowid_pk FROM assets WHERE uid=? AND is_deleted=0").pluck();
      const save = db.prepare(action === "assign" ? "INSERT OR IGNORE INTO asset_creators VALUES (?,?)"
        : "DELETE FROM asset_creators WHERE asset_id=? AND creator_id=?");
      for (const uid of uids) {
        const asset = find.get(uid);
        if (typeof asset !== "number") throw new CreatorInputError("素材不存在或已移入回收站");
        save.run(asset,id);
      }
      break;
    }
    default: throw new CreatorInputError("未知的创作者操作");
  }
  if (input.autoSubscribe === true && (action === "update" || action === "setSource")) {
    db.prepare("UPDATE creators SET subscribed=1 WHERE id=?").run(id);
    if (!db.prepare("SELECT 1 FROM creator_schedule WHERE creator_id=?").get(id)) setSchedule(db, id, -1);
  }
  return id;
}
