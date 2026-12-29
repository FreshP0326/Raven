import type Database from "better-sqlite3";
import {
  DEFAULT_AVATAR_ORDER,
  isAvatarSite,
  parseSocialAvatarUrl,
  type AvatarSite,
} from "../../avatar-sites.js";
import {
  CreatorInputError,
  avatarPolicyFromDb,
  collectCreatorAvatarAccountsFromDb,
  readCreatorAvatarBlobFromDb,
  readCreatorAvatarBlobBytesFromDb,
  resolveAllCreatorAvatarsFromDb,
  resolveCreatorAvatarFromDb,
  type AvatarItem,
  type AvatarSelection,
} from "./creators.js";

type Db = Database.Database;

export type { AvatarItem, AvatarSelection };
export const avatarPolicy = avatarPolicyFromDb;
export const resolveCreatorAvatar = resolveCreatorAvatarFromDb;
export const resolveAllCreatorAvatars = resolveAllCreatorAvatarsFromDb;
export const readCreatorAvatarBlob = readCreatorAvatarBlobFromDb;
export const readCreatorAvatarBlobBytes = readCreatorAvatarBlobBytesFromDb;

export function collectCreatorAvatarAccounts(
  db: Db,
  creatorId: string,
  order?: readonly AvatarSite[],
) {
  return collectCreatorAvatarAccountsFromDb(db, creatorId, parseSocialAvatarUrl, order);
}

export function creatorAvatarState(db: Db, creatorId: string) {
  const policy = avatarPolicyFromDb(db);
  const resolved = resolveCreatorAvatarFromDb(db, creatorId, { includeAssetFallback: true });
  const accounts = collectCreatorAvatarAccounts(db, creatorId, policy.order);
  const items = db
    .prepare(
      `SELECT site, account, profile_url AS profileUrl, source_url AS sourceUrl,
              image_hash AS hash, status, error, fetched_at AS fetchedAt
       FROM creator_avatars
       WHERE creator_id=?`,
    )
    .all(creatorId) as AvatarItem[];

  items.sort((a, b) => {
    const rankDiff = policy.order.indexOf(a.site) - policy.order.indexOf(b.site);
    const aRank = policy.order.includes(a.site) ? rankDiff : 1;
    if (policy.order.includes(a.site) && policy.order.includes(b.site) && rankDiff !== 0) return rankDiff;
    if (policy.order.includes(a.site) !== policy.order.includes(b.site)) return policy.order.includes(a.site) ? -1 : 1;
    if (!policy.order.includes(a.site) && !policy.order.includes(b.site)) {
      const fb = DEFAULT_AVATAR_ORDER.indexOf(a.site) - DEFAULT_AVATAR_ORDER.indexOf(b.site);
      if (fb !== 0) return fb;
    }
    void aRank;
    return a.account.localeCompare(b.account);
  });

  return {
    avatarPolicy: policy,
    avatarSelection: resolved.selection,
    avatarAccounts: accounts,
    avatarItems: items,
  };
}

export function creatorAvatarTarget(db: Db, creatorId: string) {
  const creator = db.prepare("SELECT id, name FROM creators WHERE id=?").get(creatorId) as
    | { id: string; name: string }
    | undefined;
  if (!creator) return null;
  const policy = avatarPolicyFromDb(db);
  const danbooruArtistId = db
    .prepare(
      "SELECT external_id FROM creator_identities WHERE creator_id=? AND provider='danbooru' AND external_id NOT GLOB '*[^0-9]*'",
    )
    .pluck()
    .get(creatorId) as string | undefined;
  const hasDiscoveredLinks = Boolean(
    db.prepare("SELECT 1 FROM creator_avatar_links WHERE creator_id=?").get(creatorId),
  );
  const accounts = collectCreatorAvatarAccounts(db, creatorId, policy.order);
  const existing = db
    .prepare(
      `SELECT site, account, status, image_hash AS hash, fetched_at AS fetchedAt
       FROM creator_avatars
       WHERE creator_id=?`,
    )
    .all(creatorId) as {
      site: AvatarSite;
      account: string;
      status: "ready" | "missing" | "error";
      hash: string | null;
      fetchedAt: number;
    }[];

  return {
    creatorId: creator.id,
    name: creator.name,
    danbooruArtistId: danbooruArtistId ?? null,
    hasDiscoveredLinks,
    accounts,
    existing,
    policy,
  };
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

export function creatorIdsForAvatarBackfill(db: Db, force: boolean): string[] {
  const policy = avatarPolicyFromDb(db);
  const creators = db
    .prepare(
      `SELECT c.id,
              cs.provider AS srcProvider,
              cs.tag AS srcTag,
              cr.urls AS remoteUrls,
              cal.urls AS linkUrls,
              cal.creator_id IS NOT NULL AS hasDiscovered
       FROM creators c
       LEFT JOIN creator_sources cs
         ON cs.creator_id=c.id AND cs.provider IN ('pixiv','x','misskey','mastodon','bluesky','gallery')
       LEFT JOIN creator_remote cr ON cr.creator_id=c.id
       LEFT JOIN creator_avatar_links cal ON cal.creator_id=c.id
       WHERE NOT EXISTS(SELECT 1 FROM creator_topics t WHERE t.id=c.id)
       ORDER BY c.name COLLATE NOCASE, c.id`,
    )
    .all() as Array<{
      id: string;
      srcProvider: string | null;
      srcTag: string | null;
      remoteUrls: string | null;
      linkUrls: string | null;
      hasDiscovered: number;
    }>;

  const identityAndExtraRows = db
    .prepare(
      `SELECT creator_id AS creatorId, provider, external_id AS val, 0 AS srcKind, 0 AS ord
       FROM creator_identities
       WHERE provider='pixiv' OR (provider='danbooru' AND external_id NOT GLOB '*[^0-9]*')
       UNION ALL
       SELECT creator_id AS creatorId, provider, tag AS val, 1 AS srcKind, rowid AS ord
       FROM creator_extra_sources
       WHERE provider IN ('pixiv','x','misskey','mastodon','bluesky','gallery') AND tag<>''
       ORDER BY srcKind ASC, ord ASC`,
    )
    .all() as Array<{ creatorId: string; provider: string; val: string; srcKind: number; ord: number }>;

  const danbooruSet = new Set<string>();
  const pixivIdentitiesByCreator = new Map<string, string[]>();
  const extraSourcesByCreator = new Map<string, Array<{ provider: string; tag: string }>>();
  for (const row of identityAndExtraRows) {
    if (row.srcKind === 0) {
      if (row.provider === "danbooru") {
        danbooruSet.add(row.creatorId);
      } else if (row.provider === "pixiv") {
        let list = pixivIdentitiesByCreator.get(row.creatorId);
        if (!list) {
          list = [];
          pixivIdentitiesByCreator.set(row.creatorId, list);
        }
        list.push(row.val);
      }
    } else {
      let list = extraSourcesByCreator.get(row.creatorId);
      if (!list) {
        list = [];
        extraSourcesByCreator.set(row.creatorId, list);
      }
      list.push({ provider: row.provider, tag: row.val });
    }
  }

  const readyByCreator = new Map<string, Set<AvatarSite>>();
  const readyRows = db
    .prepare("SELECT creator_id AS creatorId, site FROM creator_avatars WHERE status='ready' AND image_hash IS NOT NULL")
    .all() as { creatorId: string; site: AvatarSite }[];
  for (const row of readyRows) {
    let set = readyByCreator.get(row.creatorId);
    if (!set) {
      set = new Set();
      readyByCreator.set(row.creatorId, set);
    }
    set.add(row.site);
  }

  const orderSet = new Set<AvatarSite>(policy.order);
  const rankOf = (site: AvatarSite): number => {
    const idx = policy.order.indexOf(site);
    if (idx >= 0) return idx;
    const fallbackIdx = DEFAULT_AVATAR_ORDER.indexOf(site);
    return policy.order.length + (fallbackIdx >= 0 ? fallbackIdx : DEFAULT_AVATAR_ORDER.length);
  };

  const ids: string[] = [];
  for (const creator of creators) {
    const id = creator.id;
    const hasDanbooru = danbooruSet.has(id);
    const hasDiscovered = creator.hasDiscovered !== 0;

    if (!force && hasDanbooru && !hasDiscovered) {
      ids.push(id);
      continue;
    }

    const seenKeys = new Set<string>();
    let hasAnyAccount = false;
    let bestPreferredSite: AvatarSite | null = null;
    let bestPreferredRank = Number.POSITIVE_INFINITY;
    let bestPreferredAccount = "";

    const addAccount = (raw: unknown, hint?: string) => {
      if (typeof raw !== "string" || !raw.trim()) return;
      const parsed = parseSocialAvatarUrl(raw, hint);
      if (!parsed) return;
      const key = `${parsed.site}:${parsed.account}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      hasAnyAccount = true;
      if (force || !orderSet.has(parsed.site)) return;
      const rank = rankOf(parsed.site);
      if (
        rank < bestPreferredRank ||
        (rank === bestPreferredRank && parsed.account.localeCompare(bestPreferredAccount) < 0)
      ) {
        bestPreferredRank = rank;
        bestPreferredSite = parsed.site;
        bestPreferredAccount = parsed.account;
      }
    };

    const pixivIds = pixivIdentitiesByCreator.get(id);
    if (pixivIds) {
      for (const extId of pixivIds) addAccount(extId, "pixiv");
    }
    if (creator.srcProvider && creator.srcTag) {
      addAccount(creator.srcTag, creator.srcProvider);
    }
    const extras = extraSourcesByCreator.get(id);
    if (extras) {
      for (const extra of extras) addAccount(extra.tag, extra.provider);
    }
    if (creator.remoteUrls) {
      for (const url of parseUrlStrings(creator.remoteUrls)) addAccount(url);
    }
    if (creator.linkUrls) {
      for (const url of parseUrlStrings(creator.linkUrls)) addAccount(url);
    }

    if (force) {
      if (hasAnyAccount || hasDanbooru) ids.push(id);
      continue;
    }
    if (!bestPreferredSite) continue;
    const readySites = readyByCreator.get(id);
    if (!readySites?.has(bestPreferredSite)) {
      ids.push(id);
    }
  }
  return ids;
}

export function saveCreatorAvatarLinks(db: Db, creatorId: string, urls: string[]): boolean {
  if (!db.prepare("SELECT 1 FROM creators WHERE id=?").get(creatorId)) return false;
  const clean = [...new Set(urls.flatMap((url) => {
    const account = typeof url === "string" && parseSocialAvatarUrl(url);
    return account ? [account.profileUrl] : [];
  }))];
  db.prepare(
    `INSERT INTO creator_avatar_links(creator_id, urls, fetched_at) VALUES (?,?,?)
     ON CONFLICT(creator_id) DO UPDATE SET urls=excluded.urls, fetched_at=excluded.fetched_at`,
  ).run(creatorId, JSON.stringify(clean), Date.now());
  return true;
}

export function saveCreatorAvatarLinksBatch(
  db: Db,
  entries: ReadonlyArray<{ creatorId: string; urls: string[] }>,
): number {
  const exists = db.prepare("SELECT 1 FROM creators WHERE id=?");
  const upsert = db.prepare(
    `INSERT INTO creator_avatar_links(creator_id, urls, fetched_at) VALUES (?,?,?)
     ON CONFLICT(creator_id) DO UPDATE SET urls=excluded.urls, fetched_at=excluded.fetched_at`,
  );
  const now = Date.now();
  let saved = 0;
  for (const entry of entries) {
    if (!exists.get(entry.creatorId)) continue;
    const clean = [...new Set(entry.urls.flatMap((url) => {
      const account = typeof url === "string" && parseSocialAvatarUrl(url);
      return account ? [account.profileUrl] : [];
    }))];
    upsert.run(entry.creatorId, JSON.stringify(clean), now);
    saved++;
  }
  return saved;
}

export function saveCreatorAvatarResult(
  db: Db,
  input: {
    creatorId: string;
    site: AvatarSite;
    account: string;
    profileUrl: string;
    sourceUrl?: string;
    status: "ready" | "missing" | "error";
    error?: string;
    image?: { hash: string; mime: string; width: number; height: number; bytes: Buffer };
  },
): boolean {
  if (!db.prepare("SELECT 1 FROM creators WHERE id=?").get(input.creatorId)) return false;
  let imageHash: string | null = null;
  if (input.status === "ready" && input.image) {
    imageHash = input.image.hash;
    db.prepare(
      `INSERT OR IGNORE INTO creator_avatar_blobs(hash, mime, width, height, bytes)
       VALUES (?,?,?,?,?)`,
    ).run(input.image.hash, input.image.mime, input.image.width, input.image.height, input.image.bytes);
  }
  db.prepare(
    `INSERT INTO creator_avatars(creator_id, site, account, profile_url, source_url, image_hash, status, error, fetched_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(creator_id, site, account) DO UPDATE SET
       profile_url=excluded.profile_url,
       source_url=CASE WHEN excluded.status='ready' THEN excluded.source_url ELSE creator_avatars.source_url END,
       image_hash=CASE WHEN excluded.status='ready' THEN excluded.image_hash
                       WHEN excluded.status='missing' THEN NULL
                       ELSE creator_avatars.image_hash END,
       status=CASE WHEN excluded.status='error' AND creator_avatars.image_hash IS NOT NULL THEN 'ready'
                   ELSE excluded.status END,
       error=excluded.error,
       fetched_at=excluded.fetched_at`,
  ).run(
    input.creatorId,
    input.site,
    input.account,
    input.profileUrl,
    input.sourceUrl ?? "",
    imageHash,
    input.status,
    (input.error ?? "").slice(0, 300),
    Date.now(),
  );
  return true;
}

export function selectCreatorAvatar(db: Db, creatorId: string, input: Record<string, unknown>): string {
  if (!db.prepare("SELECT 1 FROM creators WHERE id=?").get(creatorId)) {
    throw new CreatorInputError("创作者不存在");
  }
  const mode = input.mode;
  if (mode === "auto") {
    db.prepare("DELETE FROM creator_avatar_selection WHERE creator_id=?").run(creatorId);
    db.prepare("DELETE FROM creator_profile_images WHERE creator_id=? AND slot='avatar'").run(creatorId);
    return creatorId;
  }
  if (mode === "site") {
    const { site, account } = input;
    if (!isAvatarSite(site) || typeof account !== "string" || !account) {
      throw new CreatorInputError("请选择有效的头像站点与账号");
    }
    const ready = db
      .prepare(
        `SELECT 1 FROM creator_avatars
         WHERE creator_id=? AND site=? AND account=? AND status='ready' AND image_hash IS NOT NULL`,
      )
      .get(creatorId, site, account);
    if (!ready) throw new CreatorInputError("该网站头像尚未获取或不可用");
    db.prepare("DELETE FROM creator_profile_images WHERE creator_id=? AND slot='avatar'").run(creatorId);
    db.prepare(
      `INSERT INTO creator_avatar_selection(creator_id, site, account, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(creator_id) DO UPDATE SET site=excluded.site, account=excluded.account, updated_at=excluded.updated_at`,
    ).run(creatorId, site, account, Date.now());
    return creatorId;
  }
  if (mode === "asset") {
    const assetUid = input.assetUid;
    if (
      typeof assetUid !== "string" ||
      !db
        .prepare(
          `INSERT OR REPLACE INTO creator_profile_images(creator_id, slot, asset_id, position)
           SELECT ac.creator_id, 'avatar', ac.asset_id, 50
           FROM asset_creators ac JOIN assets a ON a.rowid_pk=ac.asset_id
           WHERE ac.creator_id=? AND a.uid=? AND a.is_deleted=0 AND a.media_type IN ('image','animation')`,
        )
        .run(creatorId, assetUid).changes
    ) {
      throw new CreatorInputError("请选择这位画师的有效图片");
    }
    db.prepare("DELETE FROM creator_avatar_selection WHERE creator_id=?").run(creatorId);
    return creatorId;
  }
  throw new CreatorInputError("无效的头像选择方式");
}

export const ALL_AVATAR_SITES = DEFAULT_AVATAR_ORDER;
