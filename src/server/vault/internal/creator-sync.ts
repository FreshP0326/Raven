import { finishScan, scanPosts, type ScanProgress } from "./creator-scan.js";
import { recordChecks } from "./source-health.js";
import type Database from "better-sqlite3";
import type { Subscription } from "../../subscription.js";
import { syncPolicy } from "./sync-settings.js";
import { randomUUID } from "node:crypto";
import { CreatorInputError, NoDownloadSite, isRecord } from "./creators.js";
import { postKey, type Post, type Provider, type Source } from "../../creator-keys.js";

export interface SyncPlan {
  id: string;
  creatorId: string;
  folder: string | null;
  sourceVersion: string;
  started: string;
  full: boolean;
  automatic: boolean;
  review?: boolean;
  fallback?: boolean;
  taskId?: number;
  sources: Provider[];
  syncedAccounts?: Pick<Source,"provider"|"tag">[];
  maxPostIds?: Record<string, string>;
  postCounts?: Record<string, number>;
  failedSources?:Provider[];
  failures?:{id:string;reason:string}[];
  scanned: number;
  posts: (Post & { aliases?:string[]; result?:{uid:string;time:number;upgrade?:boolean} })[];
  upgraded?:number;
  next: number;
  imported: number;
  skipped?: number;
  limited: boolean;
  scanProgress?: ScanProgress;
}

export function syncSummary(plan:SyncPlan) {
  return { id:plan.id, review:plan.review, fallback:plan.fallback, taskId:plan.taskId, automatic:plan.automatic, creatorId:plan.creatorId, scanned:plan.scanned, total:plan.posts.length, next:plan.next,
    upgraded:plan.upgraded ?? 0, imported:plan.imported, limited:plan.limited,failedSources:plan.failedSources ?? [], sources:plan.sources, full:plan.full };
}

export function savedSync(db:Database.Database, creatorId:string):SyncPlan | null {
  const row = db.prepare("SELECT plan FROM creator_sync_jobs WHERE creator_id=?").pluck().get(creatorId);
  if (typeof row !== "string") return null;
  const plan = JSON.parse(row) as SyncPlan;
  if (!plan.posts) {
    const raw = db.prepare("SELECT posts FROM creator_sync_payload WHERE creator_id=?").pluck().get(creatorId);
    if (typeof raw !== "string") throw new CreatorInputError("同步计划缺少作品清单");
    plan.posts = JSON.parse(raw);
    for (const {position,result} of db.prepare("SELECT position,result FROM creator_sync_results WHERE creator_id=?")
      .iterate(creatorId) as Iterable<{position:number;result:string}>) {
      plan.posts[position].result = JSON.parse(result);
    }
  }
  return plan;
}

// Keep reviewable and legacy plans inline until the first download transaction.
export function saveBatchProgress(db:Database.Database, plan:SyncPlan, positions:number[], first:boolean) {
  const {posts,...header} = plan;
  if (first) db.prepare("INSERT INTO creator_sync_payload VALUES (?,?)").run(plan.creatorId,JSON.stringify(posts));
  const save = db.prepare("INSERT OR REPLACE INTO creator_sync_results VALUES (?,?,?)");
  for (const index of positions) {
    const result = posts[index].result;
    if (result && !first) save.run(plan.creatorId,index,JSON.stringify(result));
  }
  db.prepare("UPDATE creator_sync_jobs SET plan=? WHERE creator_id=?")
    .run(JSON.stringify({...header,total:posts.length}),plan.creatorId);
}

export function readSyncBinding(
  db: Database.Database,
  creatorId: string,
  full: boolean,
  includeInactive = false,
  opts?: { includeKnown?: boolean },
) {
  const primary = db.prepare("SELECT provider,tag,progress FROM creator_sources WHERE creator_id=?").get(creatorId) as
    { provider:Provider; tag:string; progress:string } | undefined;
  const destination=db.prepare("SELECT destination FROM creator_maintenance WHERE creator_id=?").pluck().get(creatorId);
  const folders = db.prepare("SELECT uid FROM creator_folders cf JOIN folders f ON f.id=cf.folder_id WHERE creator_id=?").pluck().all(creatorId);
  const target=destination ?? (folders.length===1?folders[0]:null);
  if((target && !folders.includes(target)) || folders.length>1 && !target)
    throw new CreatorInputError("请在发现与维护中指定同步目标");
  if (!primary) throw new CreatorInputError("未配置来源或目标文件夹已移除");
  const override = db.prepare("SELECT rules FROM creator_preferences WHERE creator_id=?").pluck().get(creatorId);
  const extras=db.prepare(`SELECT e.provider,e.tag,e.last_sync,c.last_post_id
    FROM creator_extra_sources e
    LEFT JOIN creator_extra_cursors c ON c.creator_id=e.creator_id AND c.provider=e.provider AND c.tag=e.tag
    WHERE e.creator_id=? ORDER BY e.provider,e.rowid`).all(creatorId) as
    {provider:Provider;tag:string;last_sync:string|null;last_post_id:string|null}[];
  const disabled = db.prepare("SELECT provider,tag FROM creator_source_health WHERE creator_id=? AND state='disabled' ORDER BY provider,tag").all(creatorId) as Pick<Source,"provider"|"tag">[];
  const sourceVersion = JSON.stringify([primary.provider, primary.tag, override, extras.map(e => [e.provider, e.tag]), ...disabled]);
  const progress: unknown = JSON.parse(primary.progress);
  if (!isRecord(progress)) throw new CreatorInputError("来源配置无效");
  const preference = db.prepare("SELECT policy FROM creator_subscription WHERE creator_id=?").pluck().get(creatorId);
  const policy: Subscription = typeof preference === "string" ? JSON.parse(preference) : syncPolicy(db).subscription;
  const available = new Map<Provider,string>();
  const pixiv = db.prepare("SELECT external_id FROM creator_identities WHERE creator_id=? AND provider='pixiv' ORDER BY external_id").pluck().all(creatorId)
    .map(String).filter(tag=>/^\d+$/.test(tag));
  if (pixiv.length) available.set("pixiv",pixiv[0]);
  available.set(primary.provider, primary.tag);
  for (const extra of extras) available.set(extra.provider,extra.tag);
  const rules:Record<string,unknown> = typeof override==="string"?JSON.parse(override):{};
  const includeKnown = opts?.includeKnown !== false;
  const skipped = includeKnown
    ? (db.prepare("SELECT source_key FROM creator_review_skip WHERE creator_id=?").pluck().all(creatorId) as string[])
    : [];
  const sources: Source[] = [];
  for (const provider of includeInactive ? new Set([...policy.order,...available.keys()]) : policy.order) {
    const tag = available.get(provider);
    if (!tag) continue;
    const accounts = extras.filter(e => e.provider === provider);
    if (accounts.length) {
      for (const account of accounts) {
        const after = (!full && account.last_sync) || rules.initialAfter;
        const afterId = !full && account.last_sync && typeof account.last_post_id === "string" && /^\d+$/.test(account.last_post_id)
          ? account.last_post_id : undefined;
        if (account.tag) sources.push({
          provider,
          tag: account.tag,
          after: typeof after === "string" && after ? after : undefined,
          ...(afterId ? { afterId } : {}),
        });
      }
      continue;
    }
    const last = isRecord(progress.sourceSync) ? progress.sourceSync[provider] : null;
    const stamp = isRecord(last) && last.initialSyncCompleted && last.lastSuccessfulSyncAt;
    const after = (!full && stamp) || rules.initialAfter;
    const rawLastPostId = isRecord(last) ? last.lastPostId : undefined;
    const afterId = !full && stamp && typeof rawLastPostId === "string" && /^\d+$/.test(rawLastPostId)
      ? rawLastPostId : undefined;
    const rawPostCount = isRecord(last) ? last.postCount : undefined;
    const lastPostCount = typeof rawPostCount === "number" && Number.isSafeInteger(rawPostCount) && rawPostCount >= 0
      ? rawPostCount : undefined;
    const rawVerifiedAt = isRecord(last) ? last.postCountVerifiedAt : undefined;
    const postCountVerifiedAt = typeof rawVerifiedAt === "number" && Number.isFinite(rawVerifiedAt)
      ? rawVerifiedAt : undefined;
    sources.push({
      provider,
      tag,
      after: typeof after === "string" && after ? after : undefined,
      ...(afterId ? { afterId } : {}),
      ...(lastPostCount !== undefined ? { lastPostCount } : {}),
      ...(postCountVerifiedAt !== undefined ? { postCountVerifiedAt } : {}),
    });
  }
  if (!includeInactive && policy.accounts) {
    const preferences = policy.accounts;
    for (let i = sources.length - 1; i >= 0; i--) {
      const { provider, tag } = sources[i];
      if (preferences.some(a => a.provider === provider && a.tag === tag && !a.enabled)) sources.splice(i, 1);
    }
    const rank = (source: Source) => {
      const index = preferences.findIndex(a => a.provider === source.provider && a.tag === source.tag);
      return index < 0 ? preferences.length : index;
    };
    sources.sort((a, b) => policy.order.indexOf(a.provider) - policy.order.indexOf(b.provider) || rank(a) - rank(b));
  }
  for (const {provider,tag} of disabled) {
    const index = sources.findIndex(s=>s.provider===provider && s.tag===tag);
    if (index>=0) sources.splice(index,1);
  }
  if (!sources.length && !includeInactive) throw new NoDownloadSite("已跳过，未绑定所选下载站。其他站点仅保存资料。");
  const known = new Set(skipped);
  if (includeKnown) {
    if (!full) {
      for (const key of db.prepare("SELECT source_key FROM creator_sync_exclusions").pluck().iterate()) known.add(String(key));
    }
    for (const value of db.prepare(`SELECT a.source_url FROM asset_creators ac CROSS JOIN assets a ON ac.asset_id=a.rowid_pk
      WHERE ac.creator_id=? AND a.source_url<>''${full ? " AND a.is_deleted=0" : ""}`).pluck().iterate(creatorId)) {
      try {
        const url = new URL(String(value));
        if (url.hostname === "gelbooru.com" && url.searchParams.get("id")) known.add("gelbooru:" + url.searchParams.get("id"));
        const artwork = url.pathname.match(/^\/(?:en\/)?artworks\/(\d+)/);
        if ((url.hostname==="www.pixiv.net" || url.hostname==="pixiv.net") && artwork) known.add("pixiv:"+artwork[1]);
        const match = url.pathname.match(/^\/posts\/(\d+)/);
        if (url.hostname === "danbooru.donmai.us" && match) known.add("danbooru:" + match[1]);
      } catch { /* Non-URL notes have no remote identity. */ }
    }
  }
  return { policy, folder:target as string | null, sourceVersion, known, rules, sources };
}

export function readKnownPixivArtworkIds(db: Database.Database, creatorId: string, full = false): Set<string> {
  const known = new Set<string>();
  const keys = full
    ? db.prepare(
        `SELECT s.source_key FROM asset_creators ac
         CROSS JOIN assets a ON a.rowid_pk=ac.asset_id
         CROSS JOIN creator_sync_items s ON s.asset_id=a.rowid_pk
         WHERE ac.creator_id=? AND a.is_deleted=0 AND s.source_key LIKE 'pixiv:%'
         UNION SELECT source_key FROM creator_review_skip WHERE creator_id=? AND source_key LIKE 'pixiv:%'`,
      ).pluck().iterate(creatorId, creatorId)
    : db.prepare(
        `SELECT source_key FROM creator_sync_items WHERE source_key LIKE 'pixiv:%'
         UNION SELECT source_key FROM creator_review_skip WHERE creator_id=? AND source_key LIKE 'pixiv:%'
         UNION SELECT source_key FROM creator_sync_exclusions WHERE source_key LIKE 'pixiv:%'`,
      ).pluck().iterate(creatorId);
  for (const key of keys) {
    const match = /^pixiv:(\d+)/.exec(String(key));
    if (match) known.add(match[1]);
  }
  for (const value of db.prepare(
    `SELECT a.source_url FROM asset_creators ac CROSS JOIN assets a ON ac.asset_id=a.rowid_pk
     WHERE ac.creator_id=? AND a.is_deleted=0 AND a.source_url LIKE '%pixiv.net%'`,
  ).pluck().iterate(creatorId)) {
    try {
      const url = new URL(String(value));
      const artwork = url.pathname.match(/^\/(?:en\/)?artworks\/(\d+)/);
      if ((url.hostname === "www.pixiv.net" || url.hostname === "pixiv.net") && artwork) known.add(artwork[1]);
    } catch { /* ignore */ }
  }
  return known;
}

export interface FeedPrefetchCandidate {
  creatorId: string;
  source: Source;
  canAutoComplete: boolean;
}

export function readFeedPrefetchCandidates(
  db: Database.Database,
  provider: Provider,
  creatorIds: readonly string[],
): FeedPrefetchCandidate[] {
  if (!creatorIds.length) return [];
  const hasJob = db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?");
  const hasScan = db.prepare("SELECT 1 FROM creator_scan WHERE creator_id=? AND source=?");
  const results: FeedPrefetchCandidate[] = [];
  for (const creatorId of creatorIds) {
    if (hasJob.get(creatorId)) continue;
    let binding: ReturnType<typeof readSyncBinding>;
    try {
      binding = readSyncBinding(db, creatorId, false, false, { includeKnown: false });
    } catch {
      continue;
    }
    const source = binding.sources[0];
    if (!source || source.provider !== provider) continue;
    const key = JSON.stringify([source.provider, source.tag]);
    if (hasScan.get(creatorId, key)) continue;
    const canAutoComplete =
      binding.sources.length === 1 ||
      (binding.policy.mode === "priority" && binding.sources[1]?.provider !== source.provider);
    results.push({ creatorId, source, canAutoComplete });
  }
  return results;
}

export function planPosts(db:Database.Database, creatorId:string, full:boolean, started:string,
  binding:ReturnType<typeof readSyncBinding> & {failedSources?:Provider[];maxPostIds?:Record<string,string>;postCounts?:Record<string,number>}, scanned:number, automatic=false, taskId?:number):SyncPlan {
  const { rules, folder, sources } = binding;
  const current = readSyncBinding(db, creatorId, full);
  if (current.sourceVersion !== binding.sourceVersion || current.folder !== folder ||
      JSON.stringify(current.policy) !== JSON.stringify(binding.policy))
    throw new CreatorInputError("来源已变更，请重新检查");
  const known = current.known;
  const max = Number(rules.maxItems ?? syncPolicy(db).maxItems);
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  const recordPublication = publicationRecorder(db);
  const alias = db.prepare("INSERT OR IGNORE INTO creator_sync_items VALUES (?,?,?)");
  const posts:SyncPlan["posts"] = [];
  const hashes = new Map<string,SyncPlan["posts"][number]>();
  let limited = false;
  const scanProgress: ScanProgress = {};
  for (const {post, sourceKey:key, existing} of scanPosts(db,creatorId,sources,scanProgress,full)) {
    if (existing) recordPublication(existing, post);
    if (post.provider==="pixiv" && post.pages===1 && known.has("pixiv:"+post.id)) continue;
    const previous = post.md5 && hashes.get(post.md5);
    if (previous && !known.has(key)) {
      (previous.aliases ??= []).push(key);
      known.add(key);
      continue;
    }
    if (known.has(key) || known.has(":" + post.id) || (post.md5 && known.has("md5:" + post.md5))) continue;
    if (existing !== undefined) {
      if (post.md5 && existing) alias.run(key,post.md5,existing);
      continue;
    }
    if (limit > 0 && posts.length >= limit) { limited = true; break; }
    known.add(key);
    if (post.md5) known.add("md5:" + post.md5);
    if (post.md5) hashes.set(post.md5,post);
    posts.push(post);
  }
  if (taskId && !db.prepare("SELECT 1 FROM creator_tasks WHERE id=? AND state='running'").get(taskId))
    throw new CreatorInputError("批量任务已停止");
  const review = binding.policy.review && posts.length > 0;
  if (review && taskId) {
    db.prepare("UPDATE creator_tasks SET state='completed',detail=?,updated=? WHERE id=?")
      .run("等待审核 " + posts.length + " 项",Date.now(),taskId);
  }
  const plan: SyncPlan = { id:randomUUID(), taskId:review ? undefined : taskId, automatic:automatic && !review,
    review, fallback:binding.policy.mode === "priority" && !!binding.failedSources?.length, creatorId, folder, sourceVersion:binding.sourceVersion, started, full, failedSources:binding.failedSources, sources:[...new Set(sources.map(s => s.provider))],
    syncedAccounts:sources.map(({provider,tag})=>({provider,tag})),
    maxPostIds:binding.maxPostIds,
    ...(binding.postCounts ? { postCounts: binding.postCounts } : {}),
    scanned, posts, next:0, imported:0, limited, scanProgress };
  if (plan.taskId) db.prepare("UPDATE creator_tasks SET options=json_set(options,'$.planId',?) WHERE id=?").run(plan.id,plan.taskId);
  db.prepare("INSERT INTO creator_sync_jobs(creator_id,plan) VALUES (?,?)").run(creatorId,JSON.stringify(plan));
  return plan;
}

/** Keep the earliest known posting when multiple sources share an asset. */
export function publicationRecorder(db: Database.Database) {
  const update = db.prepare(`UPDATE assets SET published_at = ?
    WHERE rowid_pk = ? AND (published_at IS NULL OR published_at > ?)`);
  return (assetId: number, post: Post) => {
    if (!post.createdAt) return;
    const time = Date.parse(post.createdAt);
    if (Number.isFinite(time)) update.run(time, assetId, time);
  };
}

/** A second subscription can select the same post. Attach its existing Vault asset without downloading it again. */
export function reuseSyncItem(db:Database.Database, plan:SyncPlan, md5:string, match?:number) {
  const post = plan.posts[plan.next];
  const key = postKey(post);
  const existing = match ? {asset_id:match,is_deleted:0} : (plan.full
    ? db.prepare(`SELECT s.asset_id,a.is_deleted FROM creator_sync_items s
        JOIN assets a ON a.rowid_pk=s.asset_id
        WHERE (s.source_key=? OR (s.md5 IS NOT NULL AND ?<>'' AND s.md5=?))
          AND s.asset_id IS NOT NULL AND a.is_deleted=0
        ORDER BY s.source_key=? DESC LIMIT 1`).get(key,md5,md5,key)
    : db.prepare(`SELECT s.asset_id,a.is_deleted FROM creator_sync_items s
        LEFT JOIN assets a ON a.rowid_pk=s.asset_id WHERE s.source_key=? OR s.md5=?
        ORDER BY s.source_key=? DESC LIMIT 1`).get(key,md5,key)) as {asset_id:number|null;is_deleted:number|null}|undefined;
  if (!existing) return false;
  if (existing.asset_id && !existing.is_deleted) {
    publicationRecorder(db)(existing.asset_id, post);
    db.prepare("INSERT OR IGNORE INTO asset_creators(asset_id,creator_id) VALUES (?,?)").run(existing.asset_id,plan.creatorId);
    if (plan.folder) {
      const folder = db.prepare("SELECT id FROM folders WHERE uid=?").pluck().get(plan.folder);
      if (folder === undefined) throw new CreatorInputError("目标文件夹已移除");
      if (db.prepare("INSERT OR IGNORE INTO asset_folders(asset_id,folder_id) VALUES (?,?)").run(existing.asset_id,folder).changes) {
        db.prepare("UPDATE folders SET direct_count=direct_count+1,updated_at=? WHERE id=?").run(Date.now(),folder);
        db.prepare("INSERT INTO meta(key,value) VALUES('folder_revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)").run();
      }
    }
    for (const source of [key,...(post.aliases ?? [])])
      db.prepare("INSERT OR IGNORE INTO creator_sync_items VALUES (?,?,?)").run(source,md5 || null,existing.asset_id);
    if (post.provider === "pixiv" && (post.pages ?? 0)>1) {
      const work = "pixiv:"+post.id;
      db.prepare("INSERT OR IGNORE INTO works VALUES (?,?)").run(work,work);
      db.prepare("INSERT OR IGNORE INTO work_pages VALUES (?,?,?)").run(existing.asset_id,work,post.page ?? 0);
    }
    db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_revision'").run();
  }
  checkpointSync(db,{...plan,next:plan.next+1},false);
  return true;
}

export function checkpointSync(db:Database.Database, plan:SyncPlan, done:boolean, reviewBatch?:string) {
  if(plan.taskId && !db.prepare("SELECT 1 FROM creator_tasks WHERE id=? AND state='running'").get(plan.taskId))
    throw new CreatorInputError("任务已停止");
  if (!done) {
    if (db.prepare("SELECT 1 FROM creator_sync_payload WHERE creator_id=?").get(plan.creatorId))
      saveBatchProgress(db,plan,[],false);
    else db.prepare("UPDATE creator_sync_jobs SET plan=? WHERE creator_id=?").run(JSON.stringify(plan), plan.creatorId);
    return;
  }
  if (plan.scanProgress) finishScan(db,plan.creatorId,plan.scanProgress,plan.limited);
  if (!plan.limited) {
    const stmt = db.prepare(`UPDATE creator_sources SET progress=json_set(progress,
      '$.lastSuccessfulSyncAt',?, '$.initialSyncCompleted',json('true'),
      '$.sourceSync.' || ? || '.lastSuccessfulSyncAt',?,
      '$.sourceSync.' || ? || '.initialSyncCompleted',json('true'))
      WHERE creator_id=?`);
    const readPrimaryLastId = db.prepare(
      `SELECT json_extract(progress,'$.sourceSync.' || ? || '.lastPostId') FROM creator_sources WHERE creator_id=?`,
    );
    const setPrimaryLastId = db.prepare(
      `UPDATE creator_sources SET progress=json_set(progress,'$.sourceSync.' || ? || '.lastPostId',?) WHERE creator_id=?`,
    );
    const readExtraLastId = db.prepare(
      `SELECT last_post_id FROM creator_extra_cursors WHERE creator_id=? AND provider=? AND tag=?`,
    );
    const setExtraLastId = db.prepare(
      `INSERT OR REPLACE INTO creator_extra_cursors(creator_id,provider,tag,last_post_id) VALUES (?,?,?,?)`,
    );
    for (const {provider,tag} of plan.syncedAccounts ?? plan.sources.map(provider=>({provider,tag:null}))) {
      const candidateMax = tag ? plan.maxPostIds?.[provider + "\0" + tag] : undefined;
      const validMax = candidateMax && /^\d+$/.test(candidateMax) ? candidateMax : undefined;
      const updatedExtra = db.prepare("UPDATE creator_extra_sources SET last_sync=? WHERE creator_id=? AND provider=? AND (? IS NULL OR tag=?)")
        .run(plan.started,plan.creatorId,provider,tag,tag).changes;
      if (updatedExtra) {
        if (validMax && tag) {
          const prev = readExtraLastId.pluck().get(plan.creatorId, provider, tag);
          const nextMax = typeof prev === "string" && /^\d+$/.test(prev) && BigInt(prev) > BigInt(validMax) ? prev : validMax;
          setExtraLastId.run(plan.creatorId, provider, tag, nextMax);
        }
        continue;
      }
      stmt.run(plan.started,provider,plan.started,provider,plan.creatorId);
      if (validMax) {
        const prev = readPrimaryLastId.pluck().get(provider, plan.creatorId);
        const nextMax = typeof prev === "string" && /^\d+$/.test(prev) && BigInt(prev) > BigInt(validMax) ? prev : validMax;
        setPrimaryLastId.run(provider, nextMax, plan.creatorId);
      }
      const postCount = tag ? plan.postCounts?.[provider + "\0" + tag] : undefined;
      if (typeof postCount === "number" && Number.isSafeInteger(postCount) && postCount >= 0) {
        db.prepare(`UPDATE creator_sources SET progress=json_set(progress,
          '$.sourceSync.' || ? || '.postCount',?,
          '$.sourceSync.' || ? || '.postCountVerifiedAt',?) WHERE creator_id=?`)
          .run(provider, postCount, provider, Date.now(), plan.creatorId);
      }
    }
  }
  if (plan.limited) db.prepare("UPDATE creator_schedule SET due=min(due,?) WHERE creator_id=?")
    .run(Date.now()+30000,plan.creatorId);
  const detail="新增 "+plan.imported+" 张 · 复用 "+(plan.next-plan.imported-(plan.upgraded ?? 0))+" 张"+(plan.upgraded?"，升级 "+plan.upgraded+" 张":"")+(plan.limited?"，还有剩余":"")+
    (plan.skipped ? " · 跳过 "+plan.skipped+" 张" : "")+
    (plan.fallback ? "，已回退到 " + plan.sources.join("、") : "")+
    (plan.failedSources?.length && !plan.fallback?"，请重试 "+plan.failedSources.join("、"):"");
  if(plan.taskId) {
    if(!db.prepare("UPDATE creator_tasks SET state=?,detail=?,updated=?,options=json_set(options,'$.added',?) WHERE id=? AND state='running'")
      .run(plan.failedSources?.length && !plan.fallback?"failed":"completed",detail,Date.now(),plan.imported,plan.taskId).changes)throw new CreatorInputError("任务已停止");
  } else {
    const options = JSON.stringify({planId:plan.id, batch:reviewBatch ?? randomUUID(), scheduled:plan.automatic,
      scope:reviewBatch ? "review" : undefined, added:plan.imported});
    db.prepare(`INSERT INTO creator_tasks(kind,target,title,options,state,detail,updated)
      SELECT 'sync',id,name,?,'completed',?,? FROM creators WHERE id=?`).run(options,detail,Date.now(),plan.creatorId);
  }
  db.prepare("DELETE FROM creator_sync_jobs WHERE creator_id=?").run(plan.creatorId);
}

export function findKnownSyncItems(
  db: Database.Database,
  creatorId: string,
  keys: readonly string[],
  md5s: readonly string[],
  full = false,
): { knownKeys: Set<string>; knownMd5s: Set<string> } {
  const knownKeys = new Set<string>();
  const knownMd5s = new Set<string>();
  const CHUNK = 400;

  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  for (let i = 0; i < uniqueKeys.length; i += CHUNK) {
    const slice = uniqueKeys.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const keySql = full
      ? `SELECT s.source_key FROM creator_sync_items s
         JOIN assets a ON a.rowid_pk=s.asset_id
         WHERE s.asset_id IS NOT NULL AND a.is_deleted=0 AND s.source_key IN (${placeholders})`
      : `SELECT source_key FROM creator_sync_items WHERE source_key IN (${placeholders})`;
    for (const row of db.prepare(keySql).pluck().all(...slice)) {
      knownKeys.add(String(row));
    }
  }

  const uniqueMd5s = [...new Set(md5s.filter(Boolean))];
  for (let i = 0; i < uniqueMd5s.length; i += CHUNK) {
    const slice = uniqueMd5s.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const md5Sql = full
      ? `SELECT s.md5 FROM creator_sync_items s
         JOIN assets a ON a.rowid_pk=s.asset_id
         WHERE s.asset_id IS NOT NULL AND a.is_deleted=0 AND s.md5 IN (${placeholders})`
      : `SELECT md5 FROM creator_sync_items WHERE md5 IN (${placeholders})`;
    for (const row of db.prepare(md5Sql).pluck().all(...slice)) {
      knownMd5s.add(String(row));
    }
    for (const row of db.prepare(`SELECT s.md5 FROM creator_image_signatures s
      JOIN assets a ON a.rowid_pk=s.asset_id AND a.blob_id=s.blob_id
      JOIN asset_creators ac ON ac.asset_id=s.asset_id
      WHERE ac.creator_id=? AND a.is_deleted=0 AND s.md5 IN (${placeholders})`).pluck().all(creatorId, ...slice)) {
      knownMd5s.add(String(row));
    }
  }

  return { knownKeys, knownMd5s };
}

export interface ZeroUpdateSyncItem {
  taskId: number;
  creatorId: string;
  provider: Provider;
  tag: string;
  started: string;
  checked: number;
  elapsed: number;
  scheduled: boolean;
  maxId?: string;
  postCount?: number;
}

export function completeZeroUpdateBatch(
  db: Database.Database,
  items: readonly ZeroUpdateSyncItem[],
): { completedTaskIds: number[]; scheduleChanged: boolean } {
  const checkTask = db.prepare(`SELECT 1 FROM creator_tasks
    WHERE id=? AND kind='sync' AND target=? AND state='queued'
      AND coalesce(json_extract(options,'$.full'),0)<>1
      AND json_extract(options,'$.probeRound') IS NULL
      AND (json_extract(options,'$.afterTaskId') IS NULL OR NOT EXISTS (
        SELECT 1 FROM creator_tasks prior WHERE prior.state IN ('queued','running')
          AND prior.id <= json_extract(creator_tasks.options,'$.afterTaskId')
      ))`);
  const hasJob = db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?");
  const hasScan = db.prepare("SELECT 1 FROM creator_scan WHERE creator_id=? LIMIT 1");
  const updateExtra = db.prepare("UPDATE creator_extra_sources SET last_sync=? WHERE creator_id=? AND provider=? AND tag=?");
  const readExtraLastId = db.prepare("SELECT last_post_id FROM creator_extra_cursors WHERE creator_id=? AND provider=? AND tag=?");
  const setExtraLastId = db.prepare("INSERT OR REPLACE INTO creator_extra_cursors(creator_id,provider,tag,last_post_id) VALUES (?,?,?,?)");
  const updatePrimary = db.prepare(`UPDATE creator_sources SET progress=json_set(progress,
    '$.lastSuccessfulSyncAt',?, '$.initialSyncCompleted',json('true'),
    '$.sourceSync.' || ? || '.lastSuccessfulSyncAt',?,
    '$.sourceSync.' || ? || '.initialSyncCompleted',json('true'))
    WHERE creator_id=?`);
  const readPrimaryLastId = db.prepare("SELECT json_extract(progress,'$.sourceSync.' || ? || '.lastPostId') FROM creator_sources WHERE creator_id=?");
  const setPrimaryLastId = db.prepare("UPDATE creator_sources SET progress=json_set(progress,'$.sourceSync.' || ? || '.lastPostId',?) WHERE creator_id=?");
  const setPrimaryCount = db.prepare(`UPDATE creator_sources SET progress=json_set(progress,
    '$.sourceSync.' || ? || '.postCount',?,
    '$.sourceSync.' || ? || '.postCountVerifiedAt',?) WHERE creator_id=?`);
  const finishTaskStmt = db.prepare(`UPDATE creator_tasks
    SET state='completed', detail='新增 0 张 · 复用 0 张', updated=?, options=json_set(options,'$.added',0)
    WHERE id=? AND state='queued'`);
  const clearScheduleError = db.prepare("UPDATE creator_schedule SET last_error=NULL WHERE creator_id=? AND last_error IS NOT NULL");

  const completedTaskIds: number[] = [];
  let scheduleChanged = false;
  for (const item of items) {
    if (!checkTask.get(item.taskId, item.creatorId)) continue;
    if (hasJob.get(item.creatorId) || hasScan.get(item.creatorId)) continue;
    const validMax = item.maxId && /^\d+$/.test(item.maxId) ? item.maxId : undefined;
    const updatedExtra = updateExtra.run(item.started, item.creatorId, item.provider, item.tag).changes;
    if (updatedExtra) {
      if (validMax) {
        const prev = readExtraLastId.pluck().get(item.creatorId, item.provider, item.tag);
        const nextMax = typeof prev === "string" && /^\d+$/.test(prev) && BigInt(prev) > BigInt(validMax) ? prev : validMax;
        setExtraLastId.run(item.creatorId, item.provider, item.tag, nextMax);
      }
    } else {
      updatePrimary.run(item.started, item.provider, item.started, item.provider, item.creatorId);
      if (validMax) {
        const prev = readPrimaryLastId.pluck().get(item.provider, item.creatorId);
        const nextMax = typeof prev === "string" && /^\d+$/.test(prev) && BigInt(prev) > BigInt(validMax) ? prev : validMax;
        setPrimaryLastId.run(item.provider, nextMax, item.creatorId);
      }
      if (typeof item.postCount === "number" && Number.isSafeInteger(item.postCount) && item.postCount >= 0) {
        setPrimaryCount.run(item.provider, item.postCount, item.provider, item.checked, item.creatorId);
      }
    }
    recordChecks(db, item.creatorId, [{
      provider: item.provider,
      tag: item.tag,
      checked: item.checked,
      elapsed: item.elapsed,
      result: { state: "ok" },
    }]);
    if (finishTaskStmt.run(item.checked, item.taskId).changes) {
      completedTaskIds.push(item.taskId);
      if (item.scheduled && clearScheduleError.run(item.creatorId).changes) {
        scheduleChanged = true;
      }
    }
  }
  return { completedTaskIds, scheduleChanged };
}
