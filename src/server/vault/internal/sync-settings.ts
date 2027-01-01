import { defaultAvatarPolicy, isAvatarPolicy, normalizeAvatarPolicy } from "../../avatar-sites.js";
import { defaultSubscription, isSubscription, parseCreatorHomepageUrl } from "../../subscription.js";
import type Database from "better-sqlite3";
import { CreatorInputError, isRecord, mutateCreator } from "./creators.js";
import { conversionDefaults, conversionOptions } from "./creator-tasks.js";

type Db = Database.Database;

const defaults = {
  subscription: defaultSubscription, avatar: defaultAvatarPolicy, enabled: true, hours: 24, catchUp: true, scans: 2, downloads: 6,
  retries: 2, rotate: true, warp: false, warpPort: 40000, autoConvert: false, replaceAfterConvert: true, includeVideos: false,
  maxItems: 0,
};

export function syncPolicy(db: Db): typeof defaults {
  const raw = db.prepare("SELECT value FROM meta WHERE key='creator_sync_policy'").pluck().get();
  if (typeof raw !== "string") return defaults;
  const parsed = JSON.parse(raw) as Partial<typeof defaults>;
  return { ...defaults, ...parsed, avatar: normalizeAvatarPolicy(parsed.avatar) };
}

export function saveSubscription(db: Db, id: unknown, policy: unknown, personal = false) {
  if (typeof id !== "string" || !db.prepare("SELECT 1 FROM creators WHERE id=?").get(id)) throw new CreatorInputError("画师不存在");
  if (db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(id)) throw new CreatorInputError("请先处理当前同步计划");
  if (policy === null) db.prepare("DELETE FROM creator_subscription WHERE creator_id=?").run(id);
  else {
    if (!isSubscription(policy, personal)) throw new CreatorInputError("请至少选择一个来源，且不要重复");
    db.prepare("INSERT OR REPLACE INTO creator_subscription VALUES (?,?)").run(id,JSON.stringify(policy));
  }
  return id;
}

export function saveCreatorSync(db: Db, input: Record<string, unknown>) {
  const id = saveSubscription(db, input.id, input.policy, true);
  if (isRecord(input.rules)) mutateCreator(db, { ...input.rules, id, action: "preferences" });
  if (input.hours !== undefined) mutateCreator(db, { id, action: "schedule", hours: input.hours });
  return id;
}

export function syncSettings(db: Db) {
  const window = db.prepare("SELECT start,end FROM creator_sync_window WHERE id=1").get() as {start:number;end:number} | undefined;
  const parallelism = Number(db.prepare("SELECT value FROM meta WHERE key='creator_conversion_limit'").pluck().get() ?? 2);
  return { ...syncPolicy(db), start:window?.start ?? 0, end:window?.end ?? 0,
    parallelism, conversion:conversionDefaults(db) };
}

export function updateSyncSettings(db: Db, patch: unknown) {
  if (!isRecord(patch)) throw new CreatorInputError("缺少同步设置");
  const current = syncSettings(db);
  const next = { ...current, ...patch };
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(current,key)) throw new CreatorInputError("未知的同步设置");
  }
  for (const key of ["enabled","catchUp","rotate","warp","autoConvert","replaceAfterConvert","includeVideos"] as const) {
    if (typeof next[key] !== "boolean") throw new CreatorInputError("开关值无效");
  }
  for (const [key,min,max] of [["hours",1,720],["scans",1,8],["downloads",1,12],["retries",0,5],["warpPort",1024,65535],["maxItems",0,100000]] as const) {
    if (!Number.isInteger(next[key]) || next[key]<min || next[key]>max) throw new CreatorInputError("同步参数超出范围");
  }
  if (!isSubscription(next.subscription)) throw new CreatorInputError("请选择有效的同步来源和入库方式");
  if (!isAvatarPolicy(next.avatar)) throw new CreatorInputError("请选择有效的头像来源优先级");
  const { conversion, parallelism, start, end, ...policy } = next;
  if (![1,2,4,6,8].includes(parallelism)) throw new CreatorInputError("转换并发只能是 1、2、4、6 或 8");
  const options = conversionOptions(conversion);
  if (start!==current.start || end!==current.end) mutateCreator(db,{action:"syncWindow",start,end});
  const save = db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)");
  save.run("creator_sync_policy",JSON.stringify(policy));
  save.run("creator_conversion_defaults",JSON.stringify({...options,replace:false}));
  save.run("creator_conversion_limit",String(parallelism));
  if (policy.enabled !== current.enabled) {
    // Leave user-paused tasks and source failures alone when toggling the scheduler.
    if (!policy.enabled) {
      db.prepare(`UPDATE creator_tasks SET state='paused',detail='定时同步已关闭',updated=?,
        options=json_set(options,'$.schedulerHeld',1)
        WHERE kind='sync' AND state='queued' AND json_extract(options,'$.scheduled')=1`).run(Date.now());
    } else {
      db.prepare(`UPDATE creator_tasks SET state='queued',detail='',updated=?,options=json_remove(options,'$.schedulerHeld')
        WHERE kind='sync' AND state='paused' AND json_extract(options,'$.schedulerHeld')=1`).run(Date.now());
    }
  }
  if (policy.hours!==current.hours) {
    db.prepare(`UPDATE creator_schedule SET hours=?,due=CASE WHEN due>? THEN due+(?-hours)*3600000 ELSE due END
      WHERE creator_id IN (SELECT creator_id FROM creator_default_schedule)`)
      .run(policy.hours,Date.now(),policy.hours);
  }
  return syncSettings(db);
}

export type HomepageProfile = { id: string; tag: string; aliases: string[]; urls: string[] };

export function applyHomepageProfile(db: Db, id: string, homepage: string, profile: HomepageProfile) {
  const home = parseCreatorHomepageUrl(homepage);
  const row = db.prepare(`SELECT c.name,c.aliases,r.urls FROM creators c JOIN creator_remote r ON r.creator_id=c.id
    WHERE c.id=? AND NOT EXISTS (SELECT 1 FROM creator_identities WHERE creator_id=c.id AND provider='danbooru')`)
    .get(id) as { name: string; aliases: string; urls: string } | undefined;
  if (!home || !row || row.urls !== JSON.stringify([homepage])) return false;

  // Keep hand-edited names. Prefer a native-script name over a romanized tag or handle.
  const native = profile.aliases.find(n => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(n));
  const name = row.name === home.label ? native ?? profile.tag : row.name;
  const aliases = new Set([...(JSON.parse(row.aliases) as string[]), profile.tag, ...profile.aliases, home.label]);
  aliases.delete(name);
  db.prepare("UPDATE creators SET name=?,aliases=? WHERE id=?").run(name, JSON.stringify([...aliases]), id);
  db.prepare("INSERT OR IGNORE INTO creator_identities VALUES ('danbooru',?,?)").run(profile.id, id);
  const urls = new Set([homepage, ...profile.urls]);
  db.prepare("UPDATE creator_remote SET urls=? WHERE creator_id=?").run(JSON.stringify([...urls]), id);
  return true;
}

export function addHomepage(db: Db, input: Record<string, unknown>, profile?: HomepageProfile) {
  const { homepage, intent, provider, tag } = input;
  if (typeof homepage !== "string" || homepage.length > 1000) throw new CreatorInputError("主页链接无效");
  const home = parseCreatorHomepageUrl(homepage);
  if (!home || (intent !== "archive" && intent !== "direct" && intent !== "matched")) throw new CreatorInputError("添加方式无效");
  const id = mutateCreator(db, { action: "create", name: home.label });
  mutateCreator(db, { action: "update", id, note: homepage });
  db.prepare("INSERT INTO creator_remote(creator_id,urls) VALUES (?,?)").run(id, JSON.stringify([homepage]));
  if (profile) applyHomepageProfile(db, id, homepage, profile);
  if (intent === "archive") return id;

  const site = intent === "direct" ? home.provider : provider;
  if (intent !== "direct" && site !== "danbooru" && site !== "gelbooru") throw new CreatorInputError("图站无效");
  mutateCreator(db, { action: "setSource", id, provider: site, tag: intent === "direct" ? home.tag : tag, autoSubscribe: true });
  const policy = syncPolicy(db).subscription;
  if (intent === "direct" || !policy.order.some(key => key === site)) {
    saveSubscription(db, id, { ...policy, order: [site] });
  }
  return id;
}
